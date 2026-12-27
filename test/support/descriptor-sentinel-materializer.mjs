import { writeFileSync } from "node:fs";

export default function materialize() {
	writeFileSync(process.env.DESCRIPTOR_SENTINEL, "materializer invoked");
	throw Object.assign(new Error("literal unexpected materializer failure"), { code: "ENOENT" });
}
