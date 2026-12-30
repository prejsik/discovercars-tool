const encoder = new TextEncoder();
const needle1 = encoder.encode('history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + location.hash);');
const replacement1 = encoder.encode('location.hash = query;');
const needle2 = encoder.encode('const params = new URLSearchParams(location.search);');
const replacement2 = encoder.encode('const params = new URLSearchParams(location.hash.slice(1) || location.search);');

function indexOfBytes(haystack, needle) {
  const first = needle[0];
  const limit = haystack.length - needle.length;
  for (let i = 0; (i = haystack.indexOf(first, i)) !== -1 && i <= limit; i++) {
    let j = 1;
    while (j < needle.length && haystack[i + j] === needle[j]) j++;
    if (j === needle.length) return i;
  }
  return -1;
}

export function protectedReportHtml(bytes) {
  const view = bytes instanceof Uint8Array
    ? bytes
    : ArrayBuffer.isView(bytes)
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes);
  const idx1 = indexOfBytes(view, needle1);
  const idx2 = indexOfBytes(view, needle2);
  if (idx1 < 0 && idx2 < 0) return new Uint8Array(view);
  if (idx1 >= 0 && idx2 >= 0) {
    const first = idx1 < idx2 ? [idx1, needle1, replacement1] : [idx2, needle2, replacement2];
    const second = idx1 < idx2 ? [idx2, needle2, replacement2] : [idx1, needle1, replacement1];
    const out = new Uint8Array(view.length - needle1.length + replacement1.length - needle2.length + replacement2.length);
    let pos = 0;
    out.set(view.subarray(0, first[0]), pos); pos += first[0];
    out.set(first[2], pos); pos += first[2].length;
    const midStart = first[0] + first[1].length;
    out.set(view.subarray(midStart, second[0]), pos); pos += second[0] - midStart;
    out.set(second[2], pos); pos += second[2].length;
    out.set(view.subarray(second[0] + second[1].length), pos);
    return out;
  }
  const [idx, needle, replacement] = idx1 >= 0 ? [idx1, needle1, replacement1] : [idx2, needle2, replacement2];
  const out = new Uint8Array(view.length - needle.length + replacement.length);
  out.set(view.subarray(0, idx), 0);
  out.set(replacement, idx);
  out.set(view.subarray(idx + needle.length), idx + replacement.length);
  return out;
}
