import io
import json
import sys

try:
    from pypdf import PdfReader, filters
except ImportError:
    sys.exit(4)

# Bound each compressed stream as well as the input, time, and output limits
# imposed by the server. The PDF parser receives a memory buffer only.
if hasattr(filters, "ZLIB_MAX_OUTPUT_LENGTH"):
    filters.ZLIB_MAX_OUTPUT_LENGTH = min(filters.ZLIB_MAX_OUTPUT_LENGTH, 12 * 1024 * 1024)

try:
    page = int(sys.argv[1])
    limit = int(sys.argv[2])
    max_pdf = 15 * 1024 * 1024
    data = sys.stdin.buffer.read(max_pdf + 1)
    if len(data) > max_pdf:
        sys.exit(2)
    reader = PdfReader(io.BytesIO(data), strict=False)
    if reader.is_encrypted:
        sys.exit(5)
    page_count = len(reader.pages)
    if page < 1 or page > page_count:
        sys.exit(3)
    text = reader.pages[page - 1].extract_text() or ""
    if not text.strip():
        text = ""
    result = {"pageCount": page_count, "text": text[:limit]}
    if len(text) > limit:
        result["truncated"] = True
    print(json.dumps(result, ensure_ascii=True))
except Exception:
    sys.exit(2)
