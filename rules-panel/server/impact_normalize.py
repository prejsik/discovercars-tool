"""Stream a published final JSON with the standard JSON decoder, preserving full decisions."""
import codecs
import hashlib
import json
import os
import sys
from pathlib import Path


class JsonStream:
    def __init__(self, handle, digest=None):
        self.handle = handle
        self.digest = digest
        self.utf8 = codecs.getincrementaldecoder("utf-8")()
        self.buffer = ""
        self.pos = 0
        self.eof = False
        self.decoder = json.JSONDecoder()
        self.ws_skip = json.decoder.WHITESPACE.match

    def fill(self):
        if self.pos > 0:
            self.buffer = self.buffer[self.pos:]
            self.pos = 0
        chunk = self.handle.read(512 * 1024)
        if not chunk:
            self.eof = True
            tail = self.utf8.decode(b"", final=True)
            if tail:
                self.buffer += tail
        else:
            if self.digest is not None:
                self.digest.update(chunk)
            self.buffer += self.utf8.decode(chunk, final=False)
        if len(self.buffer) > 8 * 1024 * 1024:
            raise ValueError("Oversized JSON item")

    def skip_ws(self):
        while True:
            self.pos = self.ws_skip(self.buffer, self.pos).end()
            if self.pos < len(self.buffer) or self.eof:
                return
            self.fill()

    def peek(self):
        self.skip_ws()
        return self.buffer[self.pos:self.pos + 1]

    def expect(self, token):
        if self.peek() != token:
            raise ValueError("Invalid JSON structure")
        self.pos += 1

    def _decode(self, capture_raw):
        self.skip_ws()
        while True:
            try:
                value, end = self.decoder.raw_decode(self.buffer, self.pos)
                if end == len(self.buffer) and not self.eof:
                    self.fill()
                    continue
                if end < len(self.buffer) and self.buffer[end] not in " \r\n\t,:}]":
                    raise ValueError("Invalid JSON delimiter")
                raw = self.buffer[self.pos:end] if capture_raw else None
                self.pos = end
                return (value, raw) if capture_raw else value
            except json.JSONDecodeError:
                if self.eof:
                    raise
                self.fill()

    def value(self):
        return self._decode(False)

    def raw_item_and_value(self):
        return self._decode(True)

    def array(self, consume, with_raw=False):
        self.expect("[")
        count = 0
        while self.peek() != "]":
            if count:
                self.expect(",")
            if with_raw:
                consume(*self.raw_item_and_value())
            else:
                consume(self.value())
            count += 1
            if count > 100000:
                raise ValueError("Oversized decision scope")
        self.expect("]")


_CANONICAL_ENCODE = json.JSONEncoder(sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode
_COMPACT_ENCODE = json.JSONEncoder(ensure_ascii=False, separators=(",", ":")).encode


def _fingerprint(item):
    return hashlib.sha256(_CANONICAL_ENCODE(item).encode("utf-8")).digest()


def _slim_copy(item):
    return {name: value for name, value in item.items() if name != "dom_repricing"}


def _open_private_rw(path):
    flags = os.O_RDWR | os.O_CREAT | os.O_TRUNC
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    fd = os.open(path, flags, 0o600)
    try:
        return os.fdopen(fd, "w+b", buffering=1024 * 1024)
    except Exception:
        os.close(fd)
        raise


def normalize(source, target):
    digest = hashlib.sha256()
    output_digest = hashlib.sha256()
    metadata = {}
    decision_slim_hashes = {}
    decision_ev_offsets = {}
    decision_ev_verified = set()
    recommendation_hashes = {}
    seen = set()
    first = True
    key_of = lambda item: (item["location"], item["start_date"], item["rental_days"])

    with source.open("rb") as handle, _open_private_rw(target) as output:
        reader = JsonStream(handle, digest)
        out_chunks = []
        out_len = 0
        written_bytes = 0

        def emit(data):
            nonlocal out_len, written_bytes
            out_chunks.append(data)
            out_len += len(data)
            written_bytes += len(data)
            if out_len >= 1024 * 1024:
                flush()

        def flush():
            nonlocal out_len
            if out_chunks:
                blob = b"".join(out_chunks)
                output_digest.update(blob)
                output.write(blob)
                out_chunks.clear()
                out_len = 0

        emit(b'{"decisions":[')

        def decision(item, raw):
            nonlocal first
            key = key_of(item)
            if key in decision_slim_hashes:
                raise ValueError("Duplicate decision")
            has_ev = "dom_repricing" in item
            slim = _slim_copy(item) if has_ev else item
            decision_slim_hashes[key] = _fingerprint(slim)
            if not first:
                emit(b",")
            if "\n" not in raw and "\r" not in raw:
                piece = raw.encode("utf-8")
            else:
                piece = _COMPACT_ENCODE(item).encode("utf-8")
            start_offset = written_bytes
            emit(piece)
            end_offset = written_bytes
            if has_ev:
                rec = recommendation_hashes.get(key)
                if rec is not None and rec[2]:
                    if _fingerprint(item["dom_repricing"]) != rec[1]:
                        raise ValueError("Inconsistent recommendations")
                    decision_ev_verified.add(key)
                else:
                    decision_ev_offsets[key] = (start_offset, end_offset)
            first = False

        def recommendation(item):
            key = key_of(item)
            if key in recommendation_hashes:
                raise ValueError("Duplicate recommendation")
            # Files published since 27.12.2026 keep the page evidence (dom_repricing) only in decisions[].
            if "dom_repricing" in item:
                recommendation_hashes[key] = (_fingerprint(_slim_copy(item)), _fingerprint(item["dom_repricing"]), True)
            else:
                recommendation_hashes[key] = (_fingerprint(item), None, False)

        reader.expect("{")
        while reader.peek() != "}":
            if seen:
                reader.expect(",")
            name = reader.value()
            if not isinstance(name, str) or name in seen:
                raise ValueError("Duplicate or invalid JSON key")
            seen.add(name)
            reader.expect(":")
            if name == "decisions":
                reader.array(decision, with_raw=True)
            elif name == "recommendations":
                reader.array(recommendation, with_raw=False)
            else:
                value = reader.value()
                if name in {"source_generated_at", "generated_at", "options", "recommendation_count", "skipped_count"}:
                    metadata[name] = value
        reader.expect("}")
        if reader.peek() or not {"decisions", "recommendations"} <= seen:
            raise ValueError("Incomplete JSON document")

        pending_ev_checks = []
        for key, (slim_hash, ev_hash, with_evidence) in recommendation_hashes.items():
            if decision_slim_hashes.get(key) != slim_hash:
                raise ValueError("Inconsistent recommendations")
            if with_evidence and key not in decision_ev_verified:
                offset = decision_ev_offsets.get(key)
                if offset is None:
                    raise ValueError("Inconsistent recommendations")
                pending_ev_checks.append((offset[0], offset[1], ev_hash))

        if pending_ev_checks:
            flush()
            output.flush()
            pending_ev_checks.sort(key=lambda entry: entry[0])
            for start_offset, end_offset, expected_ev_hash in pending_ev_checks:
                output.seek(start_offset)
                raw_decision = output.read(end_offset - start_offset)
                dec_item = json.loads(raw_decision.decode("utf-8"))
                if "dom_repricing" not in dec_item or _fingerprint(dec_item["dom_repricing"]) != expected_ev_hash:
                    raise ValueError("Inconsistent recommendations")
            output.seek(written_bytes)

        metadata["recommendationKeys"] = list(recommendation_hashes)
        metadata["normalization"] = {
            "originalSha256": digest.hexdigest(),
            "originalBytes": source.stat().st_size,
            "decisions": len(decision_slim_hashes),
            "recommendations": len(recommendation_hashes),
        }
        emit(b"]")
        for name, value in metadata.items():
            chunk = ("," + json.dumps(name) + ":" + _COMPACT_ENCODE(value)).encode("utf-8")
            emit(chunk)
        emit(b"}")
        flush()
    return {**metadata["normalization"], "outputSha256": output_digest.hexdigest()}


if __name__ == "__main__":
    try:
        print(json.dumps(normalize(Path(sys.argv[1]), Path(sys.argv[2]))))
    except Exception:
        print(json.dumps({"error": "Published final JSON failed structural or duplicate-evidence validation."}))
        sys.exit(1)
