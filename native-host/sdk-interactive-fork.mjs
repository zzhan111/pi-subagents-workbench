import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

// A pinned source fork adds an owner shutdown callback without editing the SDK installation.
const sdkRoot = new URL("./", import.meta.resolve("@earendil-works/pi-coding-agent"));
const sourceUrl = new URL("modes/interactive/interactive-mode.js", sdkRoot);
let source = await readFile(sourceUrl, "utf8");
if (createHash("sha256").update(source).digest("hex") !== "718980c4931aa457ba8f531c07c0f2ef4d2c8f1f660f044028029f59f11daa2c") throw new Error("Unsupported SDK interactive source revision.");
const marker = "    async shutdown(options) {\n";
if (source.split(marker).length !== 2) throw new Error("SDK shutdown patch target changed.");
source = source.replace(marker, `${marker}        if (this.options.onShutdown) {\n            await this.options.onShutdown(options);\n            return;\n        }\n`);
function replaceOnce(before, after) {
 if (source.split(before).length !== 2) throw new Error("SDK input-admission patch target changed.");
 source = source.replace(before, after);
}
replaceOnce("    stop(fullscreenExitOutput = this.settingsManager.getFullscreenExitOutput()) {", "    stop(fullscreenExitOutput = this.settingsManager.getFullscreenExitOutput()) {\n        stopThemeWatcher();");
replaceOnce("    setupEditorSubmitHandler() {", `    nativeAdmissionClosed = false;
    nativeInputs = new Set();
    nativeTrack(action) {
        let pending;
        try { pending = Promise.resolve(action()); }
        catch (error) { pending = Promise.reject(error); }
        this.nativeInputs.add(pending);
        pending.then(() => this.nativeInputs.delete(pending), () => this.nativeInputs.delete(pending));
        return pending;
    }
    async closeInputAdmission() {
        this.nativeAdmissionClosed = true;
        while (this.nativeInputs.size) await Promise.all([...this.nativeInputs]);
        if (this.pendingUserInputs.length) throw new Error("Accepted keyboard input remains pending.");
    }
    setupEditorSubmitHandler() {`);
replaceOnce("        this.defaultEditor.onSubmit = async (text) => {", "        this.defaultEditor.onSubmit = (text) => this.nativeAdmissionClosed ? Promise.resolve() : this.nativeTrack(async () => {");
replaceOnce("        };\n    }\n    subscribeToAgent()", "        });\n    }\n    subscribeToAgent()");
replaceOnce("                await this.session.prompt(userInput);", "                await this.nativeTrack(() => this.session.prompt(userInput));");
replaceOnce("    async handleFollowUp() {", `    handleFollowUp() {
        if (this.nativeAdmissionClosed) return Promise.resolve();
        return this.nativeTrack(() => this.nativeHandleFollowUp());
    }
    async nativeHandleFollowUp() {`);
source = source.replace(/from (["'])([^"']+)\1/g, (_match, quote, specifier) => {
 const resolved = specifier.startsWith(".") ? new URL(specifier, sourceUrl).href : import.meta.resolve(specifier);
 return `from ${quote}${resolved}${quote}`;
});
source += "\n//# sourceURL=pi-native-sdk-fork/interactive-mode.js\n";
export const { InteractiveMode } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
