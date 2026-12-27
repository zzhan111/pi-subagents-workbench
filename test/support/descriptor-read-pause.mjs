import fs from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const readFile = fs.readFile;
fs.readFile = async (...args) => {
	const result = await readFile(...args);
	if (args[0] === process.env.PI_TEST_DESCRIPTOR) {
		writeFileSync(process.env.PI_TEST_DESCRIPTOR_READ, "read");
		while (!existsSync(process.env.PI_TEST_DESCRIPTOR_RELEASE)) await new Promise(resolve => setTimeout(resolve, 10));
	}
	return result;
};
syncBuiltinESMExports();
