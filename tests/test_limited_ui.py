import base64
import functools
import http.server
import shutil
import subprocess
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
FULL = "primary-password"
DECOY = "decoy-password"
LIMITED = "limited-password"
NEW_FULL = "recovered-password"
NEW_LIMITED = "new-limited-password"
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
    "/x8AAwMCAO+/aWQAAAAASUVORK5CYII="
)
LIBRARY_IV = """() => new Promise((resolve, reject) => {
    const request = indexedDB.open("master-fnk");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
        const db = request.result;
        const store = db.transaction("kv").objectStore("kv");
        const keys = store.getAllKeys();
        keys.onsuccess = () => {
            const key = keys.result.find(key => key.startsWith("lib:"));
            const read = store.get(key);
            read.onsuccess = () => { resolve(JSON.stringify(read.result.iv)); db.close(); };
        };
    };
})"""


def create_vault(page):
    page.locator("#password").fill(FULL)
    page.locator("#password2").fill(FULL)
    page.locator("#second").fill(DECOY)
    page.locator("#second2").fill(DECOY)
    page.get_by_role("button", name="Create the lock").click()
    page.locator(".words li").first.wait_for(timeout=60000)
    words = [item.inner_text().split()[-1] for item in page.locator(".words li").all()]
    assert len(words) == 12
    for box in page.locator("[data-quiz]").all():
        box.fill(words[int(box.get_attribute("data-quiz"))])
    page.get_by_role("button", name="Save the lock").click()
    page.get_by_role("button", name="Make a film").wait_for(timeout=60000)
    return " ".join(words)


def unlock(page, password):
    page.locator("#password").fill(password)
    page.get_by_role("button", name="Unlock", exact=True).click()
    page.get_by_role("button", name="Lock", exact=True).wait_for(timeout=60000)


def set_limited_code(page, full, code):
    answers = iter([full, code, code])
    handler = lambda dialog: dialog.accept(next(answers))
    page.on("dialog", handler)
    page.get_by_role("button", name="Set or change limited code").click()
    page.get_by_text("Limited code saved.", exact=True).wait_for(timeout=60000)
    page.remove_listener("dialog", handler)


def film_card(page, name):
    return page.locator("article.card").filter(has=page.get_by_text(name, exact=True))


def forged_action(page, action, project_id=""):
    page.evaluate(
        """({action, projectId}) => {
            const button = document.createElement("button");
            button.type = "button";
            button.dataset.action = action;
            button.dataset.id = projectId;
            document.querySelector("#app").appendChild(button);
            button.click();
            button.remove();
        }""",
        {"action": action, "projectId": project_id},
    )


def assert_film_ciphertexts(page):
    module = subprocess.run(
        ["node", "-e", """require("esbuild").build({
          entryPoints: ["web/src/vault.mjs"], bundle: true, format: "esm",
          platform: "browser", write: false
        }).then(result => process.stdout.write(result.outputFiles[0].text))"""],
        cwd=ROOT, check=True, capture_output=True, text=True,
    ).stdout
    page.route("**/__test_vault.mjs", lambda route: route.fulfill(
        status=200, content_type="text/javascript", body=module
    ))
    result = page.evaluate("""async password => {
        const { unlock, decryptBytes, openFilmKey } = await import("/__test_vault.mjs");
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open("master-fnk");
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const get = key => new Promise((resolve, reject) => {
            const request = db.transaction("kv").objectStore("kv").get(key);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            const record = await get("vault");
            const full = await unlock(record, password);
            const library = JSON.parse(new TextDecoder().decode(
                await decryptBytes(full.vaultKey, await get(`lib:${full.slotId}`))));
            const film = library.projects.find(project => project.name === "Shared film");
            const key = await openFilmKey(full.vaultKey, film.filmKey);
            const result = [];
            for (const id of [film.clips[0].fileId, film.output.fileId]) {
                const ciphertext = await get(`file:${id}`);
                if (!ciphertext) throw new Error("Missing unchunked film ciphertext");
                const plaintext = await decryptBytes(key, ciphertext);
                let vaultKeyRejected = false;
                try { await decryptBytes(full.vaultKey, ciphertext); }
                catch { vaultKeyRejected = true; }
                result.push({prefix: [...plaintext.slice(0, 12)], length: plaintext.length, vaultKeyRejected});
            }
            return result;
        } finally { db.close(); }
    }""", FULL)
    assert result[0]["prefix"][:8] == list(PNG[:8])
    assert result[0]["length"] == len(PNG)
    assert bytes(result[1]["prefix"][4:8]) == b"ftyp"
    assert all(item["vaultKeyRejected"] for item in result)


def test_limited_vault_ui():
    subprocess.run(["node", "scripts/build_web.mjs"], cwd=ROOT, check=True)
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT / "dist-web"))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=shutil.which("google-chrome") or shutil.which("chromium"),
                headless=True,
                args=["--no-sandbox", "--disable-dev-shm-usage"],
            )
            try:
                page = browser.new_page(
                    viewport={"width": 390, "height": 844}, reduced_motion="reduce", service_workers="block"
                )
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(f"http://127.0.0.1:{server.server_port}/")
                phrase = create_vault(page)
                set_limited_code(page, FULL, LIMITED)

                # Import and render real media, so reopening exercises encrypted file hydration.
                page.get_by_role("button", name="Make a film").click()
                page.locator("#media-input").set_input_files(
                    {"name": "photo.png", "mimeType": "image/png", "buffer": PNG}
                )
                page.locator('[data-studio="captured"]').click(timeout=60000)
                page.get_by_text("photo.png").wait_for(timeout=60000)
                page.locator(".mode-btn.export").click()
                page.locator("#film-name").fill("Shared film")
                page.get_by_role("button", name="Create video").click()
                page.locator("video.preview").wait_for(timeout=180000)
                page.get_by_role("button", name="Films", exact=True).click()
                shared = film_card(page, "Shared film")
                shared.get_by_role("switch", name="Show with limited code").click()
                page.wait_for_function(
                    "() => document.querySelector('[data-action=toggle-limited]')?.getAttribute('aria-checked') === 'true'"
                )
                assert_film_ciphertexts(page)

                page.get_by_role("button", name="Make a film").click()
                page.locator(".mode-btn.export").click()
                page.locator("#film-name").fill("Private draft")
                previous_iv = page.evaluate(LIBRARY_IV)
                page.locator('[data-studio="music"]').click()
                page.wait_for_function(
                    f"async previous => (await ({LIBRARY_IV})()) !== previous", arg=previous_iv
                )
                page.get_by_role("button", name="Back", exact=True).click()
                private = film_card(page, "Private draft")
                private.get_by_role("button", name="Continue").wait_for()
                private_id = private.get_by_role("button", name="Continue").get_attribute("data-id")
                assert private.get_by_role("switch", name="Show with limited code").get_attribute("aria-checked") == "false"

                page.get_by_role("button", name="Make a film").click()
                page.locator(".mode-btn.export").click()
                page.locator("#film-name").fill("Shared draft")
                previous_iv = page.evaluate(LIBRARY_IV)
                page.locator('[data-studio="music"]').click()
                page.wait_for_function(
                    f"async previous => (await ({LIBRARY_IV})()) !== previous", arg=previous_iv
                )
                page.get_by_role("button", name="Back", exact=True).click()
                draft_switch = film_card(page, "Shared draft").get_by_role("switch", name="Show with limited code")
                draft_switch.click()
                page.wait_for_function(
                    "() => [...document.querySelectorAll('article.card')].find(card => card.textContent.includes('Shared draft'))?.querySelector('[data-action=toggle-limited]')?.getAttribute('aria-checked') === 'true'"
                )

                page.get_by_role("button", name="Lock", exact=True).click()
                unlock(page, LIMITED)
                assert film_card(page, "Shared film").is_visible()
                assert film_card(page, "Private draft").count() == 0
                for action in ("new-film", "import-media", "limited-code", "find-duplicates", "group-similar"):
                    assert page.locator(f'[data-action="{action}"]').count() == 0
                    forged_action(page, action)
                    assert film_card(page, "Shared film").is_visible()
                forged_action(page, "open-project", private_id)
                assert film_card(page, "Shared film").is_visible()
                film_card(page, "Shared draft").get_by_role("button", name="Continue").click()
                page.get_by_role("heading", name="Shared draft").wait_for(timeout=60000)
                for action in ("pick-media", "create-film", "delete-project", "toggle-limited"):
                    assert page.locator(f'[data-action="{action}"]').count() == 0
                    forged_action(page, action)
                    assert page.get_by_role("heading", name="Shared draft").is_visible()
                before = page.evaluate(LIBRARY_IV)
                page.evaluate("""() => {
                    const app = document.querySelector("#app");
                    const form = document.createElement("form");
                    form.dataset.action = "recover";
                    app.appendChild(form);
                    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
                    const input = document.createElement("input");
                    input.id = "film-name";
                    input.value = "Forged edit";
                    input.dataset.field = "name";
                    form.appendChild(input);
                    input.dispatchEvent(new Event("input", { bubbles: true }));
                    input.dispatchEvent(new Event("change", { bubbles: true }));
                    form.remove();
                }""")
                assert page.get_by_role("heading", name="Shared draft").is_visible()
                assert page.evaluate(LIBRARY_IV) == before
                page.get_by_role("button", name="Films", exact=True).click()
                film_card(page, "Shared film").get_by_role("button", name="Play").click()
                video = page.locator("video.preview")
                video.wait_for(timeout=60000)
                assert video.evaluate("(video) => video.src.startsWith('blob:')")
                for action in ("show-share", "download", "delete-project", "new-film"):
                    assert page.locator(f'[data-action="{action}"]').count() == 0
                    forged_action(page, action)
                    assert video.is_visible()
                page.get_by_role("button", name="Films", exact=True).click()
                page.get_by_role("button", name="Lock", exact=True).click()

                page.get_by_role("button", name="Open decoy vault").click()
                unlock(page, DECOY)
                assert page.get_by_text("No films yet.").is_visible()
                page.get_by_role("button", name="Lock", exact=True).click()
                page.get_by_role("button", name="Forgot the password").click()
                page.locator("#phrase").fill(phrase)
                page.locator("#password").fill(NEW_FULL)
                page.locator("#password2").fill(NEW_FULL)
                page.get_by_role("button", name="Set a new password").click()
                film_card(page, "Shared film").wait_for(timeout=60000)
                assert film_card(page, "Private draft").is_visible()
                set_limited_code(page, NEW_FULL, NEW_LIMITED)
                page.get_by_role("button", name="Lock", exact=True).click()
                unlock(page, NEW_LIMITED)
                film_card(page, "Shared film").get_by_role("button", name="Play").click()
                page.locator("video.preview").wait_for(timeout=60000)
                page.get_by_role("button", name="Films", exact=True).click()
                page.get_by_role("button", name="Lock", exact=True).click()
                unlock(page, NEW_FULL)
                film_card(page, "Shared film").get_by_role("switch", name="Show with limited code").click()
                page.wait_for_function(
                    "() => [...document.querySelectorAll('article.card')].find(card => card.textContent.includes('Shared film'))?.querySelector('[data-action=toggle-limited]')?.getAttribute('aria-checked') === 'false'"
                )
                page.get_by_role("button", name="Lock", exact=True).click()
                unlock(page, NEW_LIMITED)
                assert film_card(page, "Shared film").count() == 0
                assert film_card(page, "Private draft").count() == 0
                assert not errors, errors
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
