import { fileURLToPath } from "node:url";
const peers = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-ai/compat", "@earendil-works/pi-tui", "typebox", "typebox/compile", "typebox/value"];
export const peerPaths = Object.fromEntries(peers.map((name) => [name, fileURLToPath(import.meta.resolve(name))]));
