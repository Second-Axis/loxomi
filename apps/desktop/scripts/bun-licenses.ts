// Writes licenses/bun-<version>.txt: the notices for the Bun binary LM.app ships (scripts/bundle-lm.ts).
// Run it once after changing BUN.version, check the list below against that release's LICENSE.md and
// scripts/build/deps, and commit the result. The app build itself only reads the committed file.
//
//   bun scripts/bun-licenses.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUN } from "./bundle-lm";

/** The WebKit commit Bun 1.3.14 is built from (scripts/build/deps/webkit.ts at that tag). */
const WEBKIT = "5488984d20e0dbfe4be2c3ba8fb18eb81a5e0e8b";
const TINYCC = "12882eee073cfe5c7621bcfadf679e1372d4537b";

/** What Bun links in on macOS: name, repository, commit, license files. */
const PARTS: [string, string, string, string[]][] = [
  ["JavaScriptCore and WebKit (LGPL-2.0-or-later, LGPL-2.1-or-later and BSD-2-Clause)", "oven-sh/WebKit", WEBKIT,
    ["Source/JavaScriptCore/COPYING.LIB", "Source/WebCore/LICENSE-LGPL-2.1", "Source/WebCore/LICENSE-APPLE"]],
  ["TinyCC (LGPL-2.1)", "oven-sh/tinycc", TINYCC, ["COPYING"]],
  ["BoringSSL", "oven-sh/boringssl", "0c5fce43b7ed5eb6001487ee48ac65766f5ddcd1", ["LICENSE"]],
  ["Brotli", "google/brotli", "v1.1.0", ["LICENSE"]],
  ["libarchive", "libarchive/libarchive", "ded82291ab41d5e355831b96b0e1ff49e24d8939", ["COPYING"]],
  ["lol-html", "cloudflare/lol-html", "77127cd2b8545998756e8d64e36ee2313c4bb312", ["LICENSE"]],
  ["ls-hpack", "litespeedtech/ls-hpack", "8905c024b6d052f083a3d11d0a169b3c2735c8a1", ["LICENSE"]],
  ["ls-qpack", "litespeedtech/ls-qpack", "1e9c5b8e59f8161c54f168a570c8bfdc59ded0c3", ["LICENSE"]],
  ["lsquic", "litespeedtech/lsquic", "3181911301b1aa4f54c1ed690901abc674ee08fb", ["LICENSE", "LICENSE.chrome"]],
  ["mimalloc", "oven-sh/mimalloc", "f15aecb94fc8096008bf87b90c53ed682026914a", ["LICENSE"]],
  ["picohttpparser", "h2o/picohttpparser", "066d2b1e9ab820703db0837a7255d92d30f0c9f5", ["picohttpparser.h"]],
  ["Zstandard", "facebook/zstd", "f8745da6ff1ad1e7bab384bd1f9d742439278e99", ["LICENSE"]],
  ["zlib-ng", "zlib-ng/zlib-ng", "12731092979c6d07f42da27da673a9f6c7b13586", ["LICENSE.md"]],
  ["c-ares", "c-ares/c-ares", "3ac47ee46edd8ea40370222f91613fc16c434853", ["LICENSE.md"]],
  ["libdeflate", "ebiggers/libdeflate", "c8c56a20f8f621e6a966b716b31f1dedab6a41e3", ["COPYING"]],
  ["libjpeg-turbo", "libjpeg-turbo/libjpeg-turbo", "e352b02f794f701407b39af08576035ba3360d60", ["LICENSE.md", "README.ijg"]],
  ["libspng", "randy408/libspng", "fb768002d4288590083a476af628e51c3f1d47cd", ["LICENSE"]],
  ["libwebp", "webmproject/libwebp", "v1.6.0", ["COPYING", "PATENTS"]],
  ["Highway", "google/highway", "2607d3b5b0113992fe84d3848859eae13b3b52c1", ["LICENSE"]],
  ["HdrHistogram_c", "HdrHistogram/HdrHistogram_c", "be60a9987ee48d0abf0d7b6a175bad8d6c1585d1", ["LICENSE.txt"]],
  ["simdutf", "simdutf/simdutf", "master", ["LICENSE-MIT"]],
  ["base64", "aklomp/base64", "master", ["LICENSE"]],
  ["ICU", "unicode-org/icu", "main", ["LICENSE"]],
  ["uucode", "jacobsandlund/uucode", "main", ["LICENSE.md"]],
  ["uSockets (Bun's fork)", "oven-sh/bun", "bun-v" + BUN.version, ["packages/bun-usockets/LICENSE"]],
  ["uWebSockets (Bun's fork)", "oven-sh/bun", "bun-v" + BUN.version, ["packages/bun-uws/LICENSE"]],
  ["TigerBeetle IO code", "tigerbeetle/tigerbeetle", "main", ["LICENSE"]],
  ["LLVM libc++abi", "llvm/llvm-project", "llvmorg-19.1.0", ["libcxxabi/LICENSE.TXT"]],
  ["esbuild (Bun's transpiler, CSS lexer and module resolver are a port of it)", "evanw/esbuild", "main", ["LICENSE.md"]],
];

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

async function text(repo: string, ref: string, file: string) {
  const url = `https://raw.githubusercontent.com/${repo}/${ref}/${file}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  const all = (await r.text()).replace(/\r\n/g, "\n").trimEnd();
  // picohttpparser keeps its license in the header's first comment.
  return file.endsWith(".h") ? all.slice(0, all.indexOf("*/") + 2) : all;
}

const own = await text("oven-sh/bun", "bun-v" + BUN.version, "LICENSE.md");
const parts = await Promise.all(PARTS.map(async ([name, repo, ref, files]) =>
  [`==== ${name}`, `Source: https://github.com/${repo}/tree/${ref}`, "",
    ...(await Promise.all(files.map(async f => (files.length > 1 ? `[${f}]\n` : "") + await text(repo, ref, f)))).flatMap(t => [t, ""])].join("\n")));

const out = `Notices for Bun ${BUN.version}

LM.app includes the Bun ${BUN.version} program (lm/bin/bun), which runs LM's host. It is the file from Bun's
own release, unmodified: https://github.com/oven-sh/bun/releases/tag/bun-v${BUN.version}
LM starts it as a separate program. LM's own license doesn't apply to it and limits none of the rights the
licenses below give you.

Bun links JavaScriptCore (WebKit) and TinyCC, which are under the GNU Lesser General Public License. You may
change those libraries, relink Bun and run LM with the result: replace lm/bin/bun in the app with your build
and sign the app again. Reverse engineering for debugging such changes is allowed. The complete sources:
  Bun     https://github.com/oven-sh/bun/tree/bun-v${BUN.version}   (scripts/build has the build and relink steps)
  WebKit  https://github.com/oven-sh/WebKit/tree/${WEBKIT}
  TinyCC  https://github.com/oven-sh/tinycc/tree/${TINYCC}

==== Bun (MIT)

Bun's license file, below, says that Bun itself is MIT-licensed. It names no copyright holder. The MIT license:

${MIT}

==== Bun's own license file (LICENSE.md)

${own}

${parts.join("\n")}`;

const dir = resolve(import.meta.dir, "..", "licenses");
mkdirSync(dir, { recursive: true });
const file = join(dir, `bun-${BUN.version}.txt`);
writeFileSync(file, out.trimEnd() + "\n");
console.log(`${file}: ${PARTS.length} parts, ${out.length} bytes`);
