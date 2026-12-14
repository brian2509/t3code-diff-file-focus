#!/usr/bin/env node
// T3 Code mod for the Diff panel and the PR Code tab:
//   - one file at a time, with a bar to step files (‹ ›, f / F) and an "All files" toggle
//   - Ctrl+wheel over the diff zooms it (remembered), 12px / 20px rows at 100%
//   - word highlights inside changed lines
//   - soft green / red row tints, no gaps around "unchanged lines" separators
//   - 20px file tree rows
//   - file patches fetched ahead of time (T3 fetches them only as the list scrolls)
//
// Usage:
//   node patch.mjs [--asar <path>] [--check]   apply (or only check) the mod
//   node patch.mjs --restore [--asar <path>]   put the original server.asar back
//
// The patch rewrites four minified chunks inside server.asar and re-packs only the header, so the
// unpacked native modules stay as shipped. The original is kept as server.asar.orig; re-running
// a newer version of this script re-patches from that original.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const VERSION = "__t3mod7";
const ANY_VERSION = /__t3(fileFocus|mod\d+)/;
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const defaultAsar = path.join(
  process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
  "Programs",
  "t3code",
  "resources",
  "server.asar",
);
const asarPath = path.resolve(option("--asar") ?? defaultAsar);
const backupPath = `${asarPath}.orig`;

// The minified code no longer has the shape a patch expects, or the archive cannot be patched.
// Thrown rather than exiting so the archive lock is always released.
class PatchError extends Error {}

function fail(message) {
  throw new PatchError(message);
}

// ---------- asar ----------

function readHeader(file) {
  const fd = fs.openSync(file, "r");
  try {
    const sizeBuf = Buffer.alloc(8);
    fs.readSync(fd, sizeBuf, 0, 8, 0);
    const headerPickleSize = sizeBuf.readUInt32LE(4);
    const headerBuf = Buffer.alloc(headerPickleSize);
    fs.readSync(fd, headerBuf, 0, headerPickleSize, 8);
    const stringLength = headerBuf.readInt32LE(4);
    const header = JSON.parse(headerBuf.subarray(8, 8 + stringLength).toString("utf8"));
    return { file, header, dataOffset: 8 + headerPickleSize };
  } finally {
    fs.closeSync(fd);
  }
}

function encodeHeader(header) {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const aligned = (json.length + 3) & ~3;
  const headerBuf = Buffer.alloc(8 + aligned);
  headerBuf.writeUInt32LE(4 + aligned, 0);
  headerBuf.writeInt32LE(json.length, 4);
  json.copy(headerBuf, 8);
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);
  return Buffer.concat([sizeBuf, headerBuf]);
}

function readEntry(archive, entry) {
  const buffer = Buffer.alloc(entry.size);
  const fd = fs.openSync(archive.file, "r");
  try {
    fs.readSync(fd, buffer, 0, entry.size, archive.dataOffset + Number(entry.offset));
  } finally {
    fs.closeSync(fd);
  }
  return buffer;
}

function integrityOf(buffer) {
  const blockSize = 4 * 1024 * 1024;
  const blocks = [];
  for (let start = 0; start < buffer.length; start += blockSize) {
    blocks.push(createHash("sha256").update(buffer.subarray(start, start + blockSize)).digest("hex"));
  }
  return { algorithm: "SHA256", hash: createHash("sha256").update(buffer).digest("hex"), blockSize, blocks };
}

function assetsOf(archive) {
  const assets = archive.header.files?.apps?.files?.server?.files?.dist?.files?.client?.files?.assets?.files;
  if (!assets) fail("client assets not found in server.asar");
  return assets;
}

// ---------- patch helpers ----------

const id = "[\\w$]+";

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchOnce(source, regex, what) {
  const matches = [...source.matchAll(new RegExp(regex.source, "g"))];
  if (matches.length !== 1) {
    throw new PatchError(`expected one match for ${what}, found ${matches.length}. T3 Code changed; the mod needs updating.`);
  }
  return matches[0];
}

function replaceOnce(source, needle, replacement, what) {
  const first = source.indexOf(needle);
  if (first < 0 || source.indexOf(needle, first + 1) >= 0) {
    throw new PatchError(`expected one occurrence of ${what}. T3 Code changed; the mod needs updating.`);
  }
  return source.slice(0, first) + replacement + source.slice(first + needle.length);
}

// Row and word colors. In light mode they are fixed soft tints (mixing switched off on changed
// rows); in dark mode the library mixes 20% of the same muted red and green into the background.
// Line numbers stay grey on changed rows. Separators are one line tall. Runs inside the diff's
// shadow root, after T3's own overrides.
const DIFF_CSS = `
[data-diffs-header],[data-diff],[data-file],[data-error-wrapper],[data-virtualizer-buffer]{
--diffs-bg-addition-override:light-dark(#e0ebe6,#126e44)!important;
--diffs-bg-addition-number-override:light-dark(#e0ebe6,#126e44)!important;
--diffs-bg-deletion-override:light-dark(#f1e0e0,#a01212)!important;
--diffs-bg-deletion-number-override:light-dark(#f1e0e0,#a01212)!important;
--diffs-bg-addition-emphasis:light-dark(#9dc0b0,rgb(46 160 67/.4))!important;
--diffs-bg-deletion-emphasis:light-dark(#d39d9d,rgb(229 83 75/.4))!important;
--diffs-fg-number-addition-override:var(--diffs-fg-number)!important;
--diffs-fg-number-deletion-override:var(--diffs-fg-number)!important;
}
[data-line-type=change-addition],[data-line-type=change-deletion]{--mix-light:0%!important}
[data-separator=line-info],[data-separator=line-info-basic],[data-separator=metadata]{height:var(--diffs-line-height,20px)!important}
`;

// ---------- pieces shared by the Diff panel and the PR Code tab ----------

const MOD_ROOTS = "[data-t3mod-diff],[data-t3mod-pr]";

// Injected names for one view: `${prefix}Cur`, `${prefix}Box`, ...
function namesFor(prefix) {
  const n = {};
  for (const k of ["M", "SetM", "All", "SetAll", "Zoom", "SetZoom", "Box", "Picked", "Cur", "On", "Idx"]) {
    n[k] = prefix + (k === "M" ? "" : k);
  }
  return n;
}

// Declarations for the view's state, to sit inside a `let` list. `box` holds the wheel zoom
// listener, the scroller metrics and the per-render step function.
function stateDecls(R, n, headerVar) {
  return (
    `[${n.M},${n.SetM}]=(0,${R}.useState)(null),[${n.All},${n.SetAll}]=(0,${R}.useState)(!1),` +
    `[${n.Zoom},${n.SetZoom}]=(0,${R}.useState)(()=>{try{let z=parseFloat(localStorage.getItem("t3mod.diffZoom"));return z>=.6&&z<=2.5?z:1}catch{return 1}}),` +
    `[${n.Box}]=(0,${R}.useState)(()=>{let o={},h=e=>{if(!e.ctrlKey&&!e.metaKey)return;e.preventDefault();let s=Math.max(-.1,Math.min(.1,-e.deltaY/500));o.zoom?.(z=>{let n=Math.round(Math.max(.6,Math.min(2.5,z+s))*100)/100;try{localStorage.setItem("t3mod.diffZoom",String(n))}catch{}return n})};o.ref=n=>{o.el&&o.el.removeEventListener("wheel",h);o.el=n;n&&n.addEventListener("wheel",h,{passive:!1})};` +
    // The code view compares options shallowly and re-renders every diff when one changes, so
    // the metrics object is rebuilt only when the zoom changes.
    `o.metrics=z=>{if(o.mz!==z){let l=Math.round(20*z);o.mz=z;o.m={hunkLineCount:50,lineHeight:l,diffHeaderHeight:${headerVar},spacing:0,hunkSeparatorHeight:l}}return o.m};return o})`
  );
}

// f / F in the capture phase: the file tree and the code view both swallow letter keys. The
// innermost target, not the shadow host, decides whether the user is typing. With the Diff panel
// and the PR tab both on screen, the one holding focus steps; with focus elsewhere, the only
// visible one does.
function keyEffect(R, box) {
  return (
    `(0,${R}.useEffect)(()=>{let h=e=>{if(e.ctrlKey||e.metaKey||e.altKey||e.key.toLowerCase()!=="f")return;let p=e.composedPath?.()??[],t=p[0]??e.target;` +
    `if(t instanceof Element&&(t.isContentEditable||t.closest("input,textarea,select,[role=textbox]")))return;` +
    `let el=${box}.el;if(!el||!el.isConnected||el.offsetParent===null)return;let row=el.parentElement??el;` +
    `if(!p.includes(row)&&[...document.querySelectorAll(${JSON.stringify(MOD_ROOTS)})].filter(x=>x.offsetParent!==null).length!==1)return;` +
    `e.preventDefault();e.stopPropagation();${box}.step(e.shiftKey?-1:1)};` +
    `document.addEventListener("keydown",h,!0);return()=>document.removeEventListener("keydown",h,!0)},[${box}])`
  );
}

function containerStyle(n) {
  return `style:{"--diffs-font-size":12*${n.Zoom}+\`px\`,"--diffs-line-height":Math.round(20*${n.Zoom})+\`px\`,"--diffs-gap-block":\`0px\`},`;
}

// The bar above the code view. `count` is the number of files, `allFiles` the handler for the
// All files button.
function barJsx(jsxNs, n, count, allFiles, key) {
  const j = `(0,${jsxNs}.jsx)`;
  const js = `(0,${jsxNs}.jsxs)`;
  const button = (label, onClick, extra = "") =>
    `${j}(\`button\`,{type:\`button\`,className:\`shrink-0 rounded-md border border-border bg-muted px-2 text-xs font-medium text-foreground\`,style:{paddingBlock:1,cursor:\`pointer\`},${extra}onClick:${onClick},children:${label}})`;
  const zoomChip = `${n.Zoom}!==1?${button(`Math.round(${n.Zoom}*100)+\`%\``, `()=>{${n.SetZoom}(1);try{localStorage.removeItem("t3mod.diffZoom")}catch{}}`, `title:\`Reset zoom (Ctrl+wheel zooms)\`,key:\`z\`,`)}:null`;
  return (
    `${count}>0?${js}(\`div\`,{className:\`flex shrink-0 items-center gap-2 border-b border-border px-2 text-xs text-muted-foreground\`,style:{paddingBlock:3},children:` +
    `${n.On}?[` +
    `${button("`‹`", `()=>${n.Box}.step(-1)`, "title:`Previous file (Shift+F)`,key:`p`,")},` +
    `${button("`›`", `()=>${n.Box}.step(1)`, "title:`Next file (F)`,key:`n`,")},` +
    `${j}(\`span\`,{className:\`min-w-0 flex-1 truncate font-mono text-foreground\`,style:{direction:\`rtl\`,textAlign:\`left\`},title:${n.Cur},children:\`\\u200e\`+${n.Cur}+\`\\u200e\`},\`f\`),` +
    `${j}(\`span\`,{className:\`shrink-0\`,children:${n.Idx}+1+\` of \`+${count}},\`i\`),` +
    `${zoomChip},` +
    `${button("`All files`", allFiles, "key:`a`,")}` +
    `]:[` +
    `${j}(\`span\`,{className:\`min-w-0 flex-1\`,children:${count}+\` files\`},\`c\`),` +
    `${zoomChip},` +
    `${button("`One file`", `()=>${n.SetAll}(!1)`, "key:`o`,title:`Show one file at a time`,")}` +
    `]},\`${key}\`):null`
  );
}

// ---------- DiffPanel chunk ----------

export function patchDiffPanel(source) {
  const m = VERSION; // prefix for every injected name

  const reveal = matchOnce(
    source,
    new RegExp(`,(${id})=e=>\\{let t=(${id})\\.findIndex\\(t=>(${id})\\(t\\.fileDiff\\)===e\\),n=\\2\\[t\\];return n\\?\\(`),
    "revealDiffFile",
  );
  const [revealHead, revealFn, , resolvePath] = reveal;
  const afterReveal = source.slice(reveal.index, reveal.index + 1500);
  const [refDecl, , reactNs] = matchOnce(afterReveal, new RegExp(`(${id})=\\(0,(${id})\\.useRef\\)\\(null\\)`), "React namespace");
  const [, requestFile] = matchOnce(source, new RegExp(`retry:${id},requestFile:(${id}),renderableFiles:${id},remainingFileCount:${id},loadNextFiles:${id}\\}=`), "requestFile");
  const [, scopeKey] = matchOnce(
    afterReveal,
    new RegExp(`JSON\\.stringify\\(\\[(${id}),${id},${id}\\]\\);${id}\\.current!==e&&${escapeRegExp(revealFn)}\\(`),
    "collapse scope key",
  );

  const view = matchOnce(
    source,
    new RegExp(
      `\\(0,(${id})\\.jsx\\)\\(\`div\`,\\{className:\`min-h-0 min-w-0 flex-1\`,([\\s\\S]*?onClickCapture:[\\s\\S]*?)children:\\(0,\\1\\.jsx\\)\\((${id}),\\{([\\s\\S]*?)className:\`h-full min-h-0 overflow-auto\`,files:(${id}),pendingFiles:(${id}),renderCodeViewFooter:(${id}),`,
    ),
    "code view props",
  );
  const [viewText, jsxNs, clickHandlers, codeView, viewPropsHead, files, pendingVar, footerVar] = view;

  const viewEnd = matchOnce(
    source,
    new RegExp(`\\},(${id}\\?\\?${id})\\)\\}\\),(${id})\\?\\(0,${escapeRegExp(jsxNs)}\\.jsx\\)\\((${id}),\\{resizable:!0,storageKey:\`t3code:diff-file-tree-width\``),
    "code view end",
  );
  const onSelect = `onSelectFile:${revealFn}})`;
  if (source.split(onSelect).length !== 2) fail("expected one file tree onSelectFile. T3 Code changed; the mod needs updating.");

  const j = `(0,${jsxNs}.jsx)`;
  const js = `(0,${jsxNs}.jsxs)`;
  const R = reactNs;
  const n = namesFor(m);
  const { M, SetM: setM, All: all, SetAll: setAll, Zoom: zoom, SetZoom: setZoom, Box: box, Picked: picked, Cur: cur, On: on, Idx: idx } = n;

  // 1. State beside revealDiffFile. `cur` is the file on screen in one-file mode: the picked one
  //    when it belongs to this diff scope, else the first. Every reveal (tree click, chat diff
  //    link, f / F) picks that file, in either mode.
  let out = replaceOnce(
    source,
    revealHead,
    `;let ${stateDecls(R, n, `${m}Header`)},` +
      `${picked}=${M}!==null&&${M}[0]===${scopeKey}&&${files}.some(e=>e.filePath===${M}[1])?${M}[1]:null,` +
      `${cur}=!${all}&&${files}.length>0?${picked}??${files}[0].filePath:null,` +
      `${on}=${cur}!==null,` +
      `${idx}=${on}?${files}.findIndex(e=>e.filePath===${cur}):-1,` +
      `${revealFn}=e=>{${picked}!==e&&${setM}([${scopeKey},e]);` +
      revealHead.slice(revealHead.indexOf("let t=")),
    "revealDiffFile",
  );

  // 2. Stepping, the f / F keys, zoom wiring, and picking the first file when none is picked yet.
  out = replaceOnce(
    out,
    `,${refDecl}`,
    `;${box}.zoom=${setZoom};` +
      `${box}.step=d=>{let n=${files}.length;if(!n)return;let i=${files}.findIndex(e=>e.filePath===(${cur}??${picked}));i=i<0?(d>0?0:n-1):(i+d+n)%n;${revealFn}(${files}[i].filePath)};` +
      `${keyEffect(R, box)};` +
      `(0,${R}.useEffect)(()=>{if(${on}&&${picked}===null){${revealFn}(${files}[0].filePath)}});` +
      // T3 fetches file patches lazily as the list scrolls; one file at a time never scrolls, so
      // fetch the neighbours of the file on screen before f / F reaches them.
      `(0,${R}.useEffect)(()=>{let n=${files}.length;if(!${on}||${idx}<0)return;for(let d of[1,2,3,-1,-2]){let f=${files}[(${idx}+d+n*3)%n];f&&f.filePath!==${cur}&&${requestFile}(f.filePath)}},[${cur},${files}.length]);` +
      // Then the rest in the background, a few at a time, so a tree click lands on a loaded file.
      `(0,${R}.useEffect)(()=>{if(!${on})return;let l=${files}.map(e=>e.filePath).slice(0,300),i=0,r=${requestFile},t=setInterval(()=>{for(let k=0;k<4&&i<l.length;k++)r(l[i++]);i>=l.length&&clearInterval(t)},400);return()=>clearInterval(t)},[${on},${scopeKey},${files}.length]);` +
      `let ${refDecl}`,
    "reveal ref",
  );

  // 3. The code view column: the bar, then only the current file.
  const bar = barJsx(jsxNs, n, `${files}.length`, `()=>{${setAll}(!0);${revealFn}(${cur})}`, `${m}Bar`);
  out = replaceOnce(
    out,
    viewText,
    `${js}(\`div\`,{ref:${box}.ref,"data-t3mod-diff":"",className:\`flex min-h-0 min-w-0 flex-1 flex-col\`,` +
      containerStyle(n) +
      `${clickHandlers}children:[${bar},${j}(${codeView},{${viewPropsHead}` +
      `className:\`min-h-0 flex-1 overflow-auto\`,` +
      `files:${on}?${files}.filter(e=>e.filePath===${cur}):${files},` +
      `pendingFiles:${on}?${pendingVar}.filter(e=>${resolvePath}(e)===${cur}):${pendingVar},` +
      `renderCodeViewFooter:${on}?void 0:${footerVar},`,
    "code view props",
  );
  out = replaceOnce(out, viewEnd[0], viewEnd[0].replace(`)}),${viewEnd[2]}?`, () => `)]}),${viewEnd[2]}?`), "code view end");

  // 4. Tree click goes back to one-file mode on that file. The tree highlights the file on
  //    screen, so f / F and the arrows move its selection too.
  const treeProps = matchOnce(out, new RegExp(`selectedPath:(${id}),revealRequestId:(${id}),${escapeRegExp(onSelect)}`), "file tree props");
  out = replaceOnce(
    out,
    treeProps[0],
    `selectedPath:${cur}??${picked}??${treeProps[1]},revealRequestId:${treeProps[2]},onSelectFile:e=>{${setAll}(!1);${revealFn}(e)}})`,
    "file tree props",
  );

  // 5. Word highlights, and the scroller's size model kept in step with the CSS above.
  out = replaceOnce(out, "lineDiffType:`none`", "lineDiffType:`word-alt`", "lineDiffType");
  out = replaceOnce(
    out,
    "stickyHeaders:!0,",
    `stickyHeaders:!0,itemMetrics:${box}.metrics(${zoom}),`,
    "code view options",
  );

  // 6. Colors and separator height, appended to the code view's extra CSS.
  const css = matchOnce(out, new RegExp(`(${id})\\?\\{unsafeCSSExtra:\\1\\}:\\{\\}`), "unsafeCSSExtra");
  out = replaceOnce(out, css[0], `{unsafeCSSExtra:(${css[1]}?${css[1]}+\`\\n\`:\`\`)+${JSON.stringify(DIFF_CSS)}}`, "unsafeCSSExtra");

  // File header height with no block gap: 32px at every zoom (measured in a live code view, 60-250%).
  return `var ${m}Header=32;` + out;
}

// ---------- PullRequestCodeTab chunk ----------

// The PR Code tab renders the same code view and file tree as the Diff panel, from its own list
// of PR files. GitHub pages that list; the Diff panel's lazy per-file fetch does not apply here.
export function patchPrCodeTab(source) {
  const m = `${VERSION}Pr`;
  const n = namesFor(m);

  // The component, whose hooks go first so they run on every render whatever it returns early.
  const comp = matchOnce(source, new RegExp(`function ${id}\\(e\\)\\{let ${id}=\\(0,${id}\\.c\\)\\(\\d+\\),(?=\\{scrollerRef:)`), "PR code tab component");
  const namespaces = new Set([...source.matchAll(new RegExp(`\\(0,(${id})\\.use(?:State|Effect|Ref)\\)\\(`, "g"))].map((x) => x[1]));
  if (namespaces.size !== 1) throw new PatchError(`expected one React namespace in the PR code tab, found ${namespaces.size}. T3 Code changed; the mod needs updating.`);
  const [R] = namespaces;

  // Reveal: (path, range) => scroll to the file. Its body names the item list and the path getter.
  const reveal = matchOnce(
    source,
    new RegExp(`,(${id})=\\(e,t\\)=>\\{let n=(${id})\\.find\\(t=>(${id})\\(t\\.fileDiff\\)===e\\);n!==void 0&&\\(`),
    "PR reveal",
  );
  const [revealText, revealFn, items, pathOf] = reveal;
  const [, files] = matchOnce(source, new RegExp(`let ${escapeRegExp(items)}=(${id})\\.map\\(${id}\\),`), "PR file list");
  // Paging: `more` is true while another page can be fetched, `loadMore` fetches it.
  const pager = matchOnce(
    source,
    new RegExp(`,(${id})=(${id})!==null&&\\2!==${id}&&!${id}\\.isPending&&${id}\\.error===null,(${id});`),
    "PR paging",
  );
  const [, more, , pagerMemo] = pager;
  const [, loadMore] = matchOnce(source, new RegExp(`let (${id})=${escapeRegExp(pagerMemo)},`), "PR load more");

  const outer = matchOnce(
    source,
    new RegExp(`\\(0,(${id})\\.jsx\\)\\(\`div\`,\\{className:\`relative min-h-0 min-w-0 flex-1\`,(?="aria-keyshortcuts")`),
    "PR code view column",
  );
  const jsxNs = outer[1];
  const j = `(0,${jsxNs}.jsx)`;
  const inner = matchOnce(
    source,
    new RegExp(`children:\\(0,${escapeRegExp(jsxNs)}\\.jsx\\)\\((${id}),\\{value:(${id}),children:\\(0,${escapeRegExp(jsxNs)}\\.jsx\\)\\((${id}),\\{className:\`@container h-full overflow-auto \\[scrollbar-gutter:stable\\]\`,`),
    "PR code view",
  );
  const [innerText, provider, providerValue, codeView] = inner;
  const end = matchOnce(source, new RegExp(`unsafeCSSExtra:(\`\\$\\{${id}\\}\\\\n\\$\\{${id}\\}\`)\\}\\)`), "PR unsafeCSSExtra");

  // 1. Hooks at the top: state, f / F, and an effect that runs after every render.
  let out = replaceOnce(
    source,
    comp[0],
    `${comp[0]}${stateDecls(R, n, `${m}Header`)},${m}Keys=${keyEffect(R, n.Box)},${m}After=(0,${R}.useEffect)(()=>${n.Box}.after?.()),`,
    "PR hooks",
  );

  // 2. Focus state beside the reveal, which now also picks the file.
  out = replaceOnce(
    out,
    revealText,
    `,${n.Picked}=${n.M}!==null&&${files}.some(e=>e.path===${n.M})?${n.M}:null,` +
      `${n.Cur}=!${n.All}&&${files}.length>0?${n.Picked}??${files}[0].path:null,` +
      `${n.On}=${n.Cur}!==null,` +
      `${n.Idx}=${n.On}?${files}.findIndex(e=>e.path===${n.Cur}):-1,` +
      `${m}Wire=(${n.Box}.zoom=${n.SetZoom},` +
      `${n.Box}.step=d=>{let c=${files}.length;if(!c)return;let i=${files}.findIndex(e=>e.path===(${n.Cur}??${n.Picked}));i=i<0?(d>0?0:c-1):(i+d+c)%c;${revealFn}(${files}[i].path)},` +
      // One file at a time never scrolls to the "load more" footer, so keep fetching pages, and
      // open on the first file.
      `${n.Box}.after=()=>{${n.On}&&${n.Picked}===null&&${revealFn}(${files}[0].path);${n.On}&&${more}&&${loadMore}()},0),` +
      `${revealFn}=(e,t)=>{${n.Picked}!==e&&${n.SetM}(e);` +
      revealText.slice(revealText.indexOf("let n=")),
    "PR reveal",
  );

  // 3. The code view column: the bar, then only the current file, without the paging footer.
  const bar = barJsx(jsxNs, n, `${files}.length`, `()=>{${n.SetAll}(!0);${revealFn}(${n.Cur})}`, `${m}Bar`);
  out = replaceOnce(
    out,
    outer[0],
    `${j}(\`div\`,{ref:${n.Box}.ref,"data-t3mod-pr":"",${containerStyle(n)}className:\`relative flex min-h-0 min-w-0 flex-1 flex-col\`,`,
    "PR code view column",
  );
  out = replaceOnce(
    out,
    innerText,
    `children:${j}(${provider},{value:${providerValue},children:[${bar},${j}(${codeView},{className:\`@container min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]\`,`,
    "PR code view",
  );
  // Close the code view call with a key and the provider's new children array.
  out = replaceOnce(out, end[0], `unsafeCSSExtra:${end[1]}+${JSON.stringify(`\n${DIFF_CSS}`)}},\`${m}View\`)]`, "PR unsafeCSSExtra");
  out = replaceOnce(out, `items:${items},`, `items:${n.On}?${items}.filter(e=>${pathOf}(e.fileDiff)===${n.Cur}):${items},`, "PR items");
  const footer = matchOnce(out, new RegExp(`renderCodeViewFooter:(${id}),`), "PR footer");
  out = replaceOnce(out, footer[0], `renderCodeViewFooter:${n.On}?void 0:${footer[1]},`, "PR footer");

  // 4. Tree: a click goes back to one-file mode; the selection follows the file on screen.
  out = replaceOnce(
    out,
    `onSelectFile:${revealFn},`,
    `selectedPath:${n.Cur}??void 0,onSelectFile:e=>{${n.SetAll}(!1);${revealFn}(e)},`,
    "PR file tree",
  );

  // 5. Word highlights and the scroller's size model, as in the Diff panel.
  out = replaceOnce(out, "lineDiffType:`none`", "lineDiffType:`word-alt`", "PR lineDiffType");
  out = replaceOnce(out, "stickyHeaders:!0,", `stickyHeaders:!0,itemMetrics:${n.Box}.metrics(${n.Zoom}),`, "PR code view options");

  return `var ${m}Header=32;` + out;
}

// ---------- DiffFileTree chunk ----------

const TREE_NEEDLE = "density:`compact`,flattenEmptyDirectories:!0,initialExpansion:`open`";

export function patchDiffTree(source) {
  return `/*${VERSION}*/` + replaceOnce(source, TREE_NEEDLE, `itemHeight:20,${TREE_NEEDLE}`, "diff file tree options");
}

// ---------- thread key handler chunk ----------

// T3 sends any letter typed outside a text field to the composer and stops the event. f / F from
// inside the Diff panel or the PR Code tab (diff or file tree) are left alone so those can step
// files with them. The handler is found by its shape: an arrow whose first statement bails out on
// [data-keybinding-capture], followed shortly by the composer's insertTextAtEnd.
const KEYS_REGEX = /\b([A-Za-z_$][\w$]*)=>\{if\([^;{}]*?closest\(`\[data-keybinding-capture\]`\)[^;{}]*?\)return;(?=[\s\S]{0,1500}?\.insertTextAtEnd\()/;
const KEYS_NEEDLE = "[data-keybinding-capture]";

export function patchThreadKeys(source) {
  const m = matchOnce(source, KEYS_REGEX, "thread key handler");
  const t = m[1];
  const guard = `if((${t}.key==="f"||${t}.key==="F")&&!${t}.ctrlKey&&!${t}.metaKey&&!${t}.altKey&&${t}.target instanceof Node&&[...document.querySelectorAll(${JSON.stringify(MOD_ROOTS)})].some(x=>(x.parentElement??x).contains(${t}.target)))return;`;
  const at = m.index + m[0].length;
  return `/*${VERSION}*/` + source.slice(0, at) + guard + source.slice(at);
}

// ---------- main ----------

function syntaxCheck(name, code) {
  const tmp = path.join(os.tmpdir(), `t3-mod-${process.pid}-${name.replace(/\W/g, "_")}.mjs`);
  fs.writeFileSync(tmp, code);
  try {
    execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" });
  } catch (error) {
    throw new PatchError(`patched ${name} does not parse:\n${error.stderr?.toString() ?? error}`);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function findChunks(archive) {
  const assets = assetsOf(archive);
  const panelNames = Object.keys(assets).filter((name) => /^DiffPanel-.*\.js$/.test(name));
  if (panelNames.length !== 1) fail(`expected one DiffPanel chunk, found ${panelNames.length}`);
  const tree = Object.keys(assets)
    .filter((name) => name.endsWith(".js") && !assets[name].unpacked && !assets[name].files)
    .filter((name) => readEntry(archive, assets[name]).toString("utf8").includes(TREE_NEEDLE));
  if (tree.length !== 1) fail(`expected one diff file tree chunk, found ${tree.length}`);
  // The thread view's key handler moves between chunks across builds (ThreadRouteView, ChatView).
  const keys = Object.keys(assets)
    .filter((name) => name.endsWith(".js") && name !== panelNames[0] && !assets[name].unpacked && !assets[name].files)
    .filter((name) => {
      const text = readEntry(archive, assets[name]).toString("utf8");
      return text.includes(KEYS_NEEDLE) && KEYS_REGEX.test(text);
    });
  if (keys.length !== 1) fail(`expected one thread key handler chunk, found ${keys.length}`);
  const pr = Object.keys(assets).filter((name) => /^PullRequestCodeTab-.*\.js$/.test(name));
  return { assets, panel: panelNames[0], tree: tree[0], keys: keys[0], pr: pr.length === 1 ? pr[0] : null };
}

function restore() {
  if (!fs.existsSync(backupPath)) fail(`no backup at ${backupPath}`);
  fs.copyFileSync(backupPath, asarPath);
  console.log(`restored ${asarPath} from backup`);
}

// The watcher and install.ps1 can both run the patcher; only one may rewrite the archive.
function withLock(fn) {
  const lock = `${asarPath}.lock`;
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() - fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs > 600_000) fs.rmSync(lock, { force: true });
      else if (Date.now() > deadline) fail(`another patcher holds ${lock}`);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function apply() {
  if (!fs.existsSync(asarPath)) fail(`not found: ${asarPath}`);
  const current = readHeader(asarPath);
  const currentAssets = assetsOf(current);
  const panelName = Object.keys(currentAssets).find((name) => /^DiffPanel-.*\.js$/.test(name));
  if (!panelName) fail("DiffPanel chunk not found");
  const currentPanel = readEntry(current, currentAssets[panelName]).toString("utf8");
  if (currentPanel.includes(VERSION)) {
    console.log(`already patched (${panelName}, ${VERSION})`);
    return;
  }

  // An older version of the mod is installed: start again from the original archive.
  let base = current;
  if (ANY_VERSION.test(currentPanel)) {
    if (!fs.existsSync(backupPath)) fail("an older mod is installed but there is no server.asar.orig to re-patch from");
    base = readHeader(backupPath);
    if (!assetsOf(base)[panelName]) fail("server.asar.orig is from another T3 Code version; reinstall T3 Code or restore first");
  }

  const { assets, panel, tree, keys, pr } = findChunks(base);
  const patchOne = ([name, patch]) => {
    const code = patch(readEntry(base, assets[name]).toString("utf8"));
    syntaxCheck(name, code);
    return [name, Buffer.from(code, "utf8")];
  };
  const changes = [
    [panel, patchDiffPanel],
    [tree, patchDiffTree],
    [keys, patchThreadKeys],
  ].map(patchOne);
  // The PR Code tab is optional: when its code no longer matches, the rest still applies.
  try {
    if (!pr) throw new PatchError("PullRequestCodeTab chunk not found");
    changes.push(patchOne([pr, patchPrCodeTab]));
  } catch (error) {
    if (!(error instanceof PatchError)) throw error;
    console.log(`warning: PR Code tab left as is (${error.message})`);
  }
  console.log(`patch applies cleanly to ${changes.map(([name]) => name).join(", ")}`);
  if (flag("--check")) return;
  let appendAt = fs.statSync(base.file).size - base.dataOffset;
  for (const [name, buffer] of changes) {
    const entry = assets[name];
    entry.offset = String(appendAt);
    entry.size = buffer.length;
    entry.integrity = integrityOf(buffer);
    appendAt += buffer.length;
  }
  const headerBytes = encodeHeader(base.header);

  const tmp = `${asarPath}.tmp`;
  const out = fs.openSync(tmp, "w");
  const input = fs.openSync(base.file, "r");
  try {
    fs.writeSync(out, headerBytes);
    const chunk = Buffer.alloc(8 * 1024 * 1024);
    let position = base.dataOffset;
    for (;;) {
      const read = fs.readSync(input, chunk, 0, chunk.length, position);
      if (read === 0) break;
      fs.writeSync(out, chunk, 0, read);
      position += read;
    }
    for (const [, buffer] of changes) fs.writeSync(out, buffer);
  } finally {
    fs.closeSync(input);
    fs.closeSync(out);
  }

  const check = readHeader(tmp);
  const checkAssets = assetsOf(check);
  for (const [name, buffer] of changes) {
    if (!readEntry(check, checkAssets[name]).equals(buffer)) {
      fs.rmSync(tmp, { force: true });
      fail("verification of the rewritten archive failed; nothing changed");
    }
  }

  if (base === current) {
    fs.copyFileSync(asarPath, backupPath);
    console.log(`backup: ${backupPath}`);
  }

  // Right after the app quits, Windows or a virus scan can still hold the file for a moment.
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      fs.renameSync(tmp, asarPath);
      break;
    } catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code) || Date.now() > deadline) {
        fs.rmSync(tmp, { force: true });
        fail(`cannot replace ${asarPath} (${error.code}). Is T3 Code still running?`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
  console.log(`patched ${asarPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (flag("--restore")) withLock(restore);
    else if (flag("--check")) apply();
    else withLock(apply);
  } catch (error) {
    if (!(error instanceof PatchError)) throw error;
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
}
