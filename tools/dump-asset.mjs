// Dev helper: copies client assets out of server.asar. node dump-asset.mjs <asar> <regex> <outDir>
import fs from "node:fs";
import path from "node:path";

const [, , asar, pattern, outDir] = process.argv;
const fd = fs.openSync(asar, "r");
const size = Buffer.alloc(8);
fs.readSync(fd, size, 0, 8, 0);
const headerSize = size.readUInt32LE(4);
const headerBuf = Buffer.alloc(headerSize);
fs.readSync(fd, headerBuf, 0, headerSize, 8);
const header = JSON.parse(headerBuf.subarray(8, 8 + headerBuf.readInt32LE(4)).toString());
const assets = header.files.apps.files.server.files.dist.files.client.files.assets.files;
fs.mkdirSync(outDir, { recursive: true });
for (const [name, entry] of Object.entries(assets)) {
  if (!new RegExp(pattern).test(name) || entry.unpacked || entry.files) continue;
  const buf = Buffer.alloc(entry.size);
  fs.readSync(fd, buf, 0, entry.size, 8 + headerSize + Number(entry.offset));
  fs.writeFileSync(path.join(outDir, name), buf);
}
