#!/usr/bin/env python3
"""Extract searchable text from PDF and modern Office files.

Usage:
    python3 extract_text.py <extension> <absolute-path>

The result is a JSON object on stdout:
    {"text": "...", "warnings": ["..."], "meta": {"pages": 3}}

The text is deliberately shaped as lightweight Markdown. Page, slide, and
sheet headings become the chunker's heading path so search results can show
which page/sheet a chunk came from.
"""

from __future__ import annotations

import json
import hashlib
import io
import re
import sys
import unicodedata
from pathlib import Path


def _clean_line(value: object) -> str:
    if value is None:
        text = ""
    elif isinstance(value, bool):
        text = "true" if value else "false"
    else:
        text = str(value)
    return re.sub(r"\s+", " ", text).strip()


def _document_title(path: Path) -> str:
    title = path.stem.replace("\n", " ").strip()
    return title or path.name


def _image_record(assets_dir: Path | None, raw: bytes, heading: str) -> dict | None:
    """Persist one raster image for the optional vision pass."""
    if assets_dir is None or not raw:
        return None
    from PIL import Image

    digest = hashlib.sha256(raw).hexdigest()
    try:
        with Image.open(io.BytesIO(raw)) as source:
            source.seek(0)
            image = source.convert("RGB")
            image.thumbnail((2048, 2048))
            target = assets_dir / f"{digest}.png"
            if not target.exists():
                image.save(target, format="PNG")
    except Exception:
        return None
    return {"path": str(target), "hash": digest, "heading": heading}


def _image_relationships(document) -> list[bytes]:
    images: list[bytes] = []
    for relationship in document.part.rels.values():
        if relationship.reltype.endswith("/image"):
            try:
                images.append(relationship.target_part.blob)
            except Exception:
                continue
    return images


def extract_pdf(path: Path, assets_dir: Path | None = None) -> tuple[str, list[str], dict, list[dict]]:
    from pypdf import PdfReader

    reader = PdfReader(str(path))
    warnings: list[str] = []
    if getattr(reader, "is_encrypted", False):
        try:
            decrypted = reader.decrypt("")
        except Exception as error:  # pypdf raises several password errors
            raise ValueError(f"PDF is encrypted and cannot be read: {error}") from error
        if not decrypted:
            raise ValueError("PDF is encrypted and needs a password")

    parts = [f"# {_document_title(path)}"]
    images: list[dict] = []
    pages = list(reader.pages)
    for page_number, page in enumerate(pages, start=1):
        try:
            text = page.extract_text() or ""
        except Exception as error:
            warnings.append(f"第 {page_number} 页提取失败：{error}")
            continue
        # PDF font mappings sometimes yield compatibility radicals (e.g. ⼆ for 二).
        text = unicodedata.normalize("NFKC", text)
        text = "\n".join(line.rstrip() for line in text.splitlines()).strip()
        if text:
            parts.append(f"## 第 {page_number} 页\n\n{text}")
        else:
            image_count_before = len(images)
            if assets_dir is not None:
                try:
                    for image in page.images:
                        record = _image_record(assets_dir, image.data, f"第 {page_number} 页")
                        if record is not None:
                            images.append(record)
                except Exception as error:
                    warnings.append(f"第 {page_number} 页图片提取失败：{error}")
            if len(images) == image_count_before:
                warnings.append(f"第 {page_number} 页没有可提取的文本（可能是扫描件，需要 OCR）")
    if len(parts) == 1:
        warnings.append("PDF 中没有可提取的文本")
    return "\n\n".join(parts) + "\n", warnings, {"pages": len(pages)}, images


def _docx_heading_prefix(paragraph) -> str:
    try:
        style_name = paragraph.style.name or ""
    except Exception:
        style_name = ""
    match = re.search(r"(?:heading|标题)\s*(\d+)", style_name, re.IGNORECASE)
    if match:
        level = min(6, max(1, int(match.group(1))))
        return "#" * level + " "
    if style_name.strip().lower() in {"title", "标题"}:
        return "# "
    return ""


def _docx_table_lines(table) -> list[str]:
    lines: list[str] = []
    for row in table.rows:
        cells = [_clean_line(cell.text) for cell in row.cells]
        if any(cells):
            lines.append(" | ".join(cells).rstrip())
    return lines


def extract_docx(path: Path, assets_dir: Path | None = None) -> tuple[str, list[str], dict, list[dict]]:
    from docx import Document
    from docx.oxml.table import CT_Tbl
    from docx.oxml.text.paragraph import CT_P
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    document = Document(str(path))
    warnings: list[str] = []
    parts = [f"# {_document_title(path)}"]
    paragraphs = 0
    tables = 0

    for child in document.element.body.iterchildren():
        if isinstance(child, CT_P):
            paragraph = Paragraph(child, document)
            text = paragraph.text.strip()
            if not text:
                continue
            paragraphs += 1
            parts.append(_docx_heading_prefix(paragraph) + text)
        elif isinstance(child, CT_Tbl):
            table = Table(child, document)
            lines = _docx_table_lines(table)
            if lines:
                tables += 1
                parts.append("## 表格 %d\n\n%s" % (tables, "\n".join(lines)))

    if paragraphs == 0 and tables == 0:
        warnings.append("Word 文档中没有可提取的文本")
    images: list[dict] = []
    if paragraphs == 0 and tables == 0 and assets_dir is not None:
        for raw in _image_relationships(document):
            record = _image_record(assets_dir, raw, "文档图片")
            if record is not None:
                images.append(record)
    return "\n\n".join(parts) + "\n", warnings, {"paragraphs": paragraphs, "tables": tables}, images


def extract_xlsx(path: Path, assets_dir: Path | None = None) -> tuple[str, list[str], dict, list[dict]]:
    from openpyxl import load_workbook

    workbook = load_workbook(str(path), read_only=True, data_only=True)
    warnings: list[str] = []
    parts = [f"# {_document_title(path)}"]
    sheet_count = 0
    row_count = 0
    try:
        for sheet in workbook.worksheets:
            lines: list[str] = []
            for row in sheet.iter_rows(values_only=True):
                cells = [_clean_line(value) for value in row]
                if any(cells):
                    lines.append(" | ".join(cells).rstrip())
            if lines:
                sheet_count += 1
                row_count += len(lines)
                parts.append(f"## 工作表 {sheet.title}\n\n" + "\n".join(lines))
            else:
                warnings.append(f"工作表 {sheet.title} 没有可提取的文本")
    finally:
        workbook.close()
    if sheet_count == 0:
        warnings.append("Excel 工作簿中没有可提取的文本")
    return "\n\n".join(parts) + "\n", warnings, {"sheets": sheet_count, "rows": row_count}, []


def _pptx_shape_text(shape) -> list[str]:
    blocks: list[str] = []
    if getattr(shape, "has_text_frame", False):
        text = (shape.text or "").strip()
        if text:
            blocks.append(text)
    if getattr(shape, "has_table", False):
        lines = []
        for row in shape.table.rows:
            cells = [_clean_line(cell.text) for cell in row.cells]
            if any(cells):
                lines.append(" | ".join(cells).rstrip())
        if lines:
            blocks.append("\n".join(lines))
    # Grouped shapes expose their own .shapes collection.
    if getattr(shape, "shapes", None) is not None:
        for child in shape.shapes:
            blocks.extend(_pptx_shape_text(child))
    return blocks


def _pptx_shape_images(shape) -> list[bytes]:
    images: list[bytes] = []
    try:
        image = shape.image
        if image is not None:
            images.append(image.blob)
    except (AttributeError, ValueError):
        pass
    if getattr(shape, "shapes", None) is not None:
        for child in shape.shapes:
            images.extend(_pptx_shape_images(child))
    return images


def extract_pptx(path: Path, assets_dir: Path | None = None) -> tuple[str, list[str], dict, list[dict]]:
    from pptx import Presentation

    presentation = Presentation(str(path))
    warnings: list[str] = []
    parts = [f"# {_document_title(path)}"]
    slide_count = 0
    empty_slides: list[int] = []
    images: list[dict] = []
    for slide_number, slide in enumerate(presentation.slides, start=1):
        blocks: list[str] = []
        for shape in slide.shapes:
            blocks.extend(_pptx_shape_text(shape))
        notes = ""
        try:
            if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
                notes = slide.notes_slide.notes_text_frame.text.strip()
        except Exception:
            notes = ""
        if notes:
            blocks.append("### 演讲者备注\n\n" + notes)
        if blocks:
            slide_count += 1
            parts.append(f"## 第 {slide_number} 张幻灯片\n\n" + "\n\n".join(blocks))
        else:
            image_count_before = len(images)
            if assets_dir is not None:
                for shape in slide.shapes:
                    for raw in _pptx_shape_images(shape):
                        record = _image_record(assets_dir, raw, f"第 {slide_number} 张幻灯片")
                        if record is not None:
                            images.append(record)
            if len(images) == image_count_before:
                # A genuinely blank slide has no text and no image. Record it
                # in metadata without treating the whole document as failed.
                empty_slides.append(slide_number)
    if slide_count == 0:
        warnings.append("PowerPoint 演示文稿中没有可提取的文本")
    return (
        "\n\n".join(parts) + "\n",
        warnings,
        {"slides": len(presentation.slides), "emptySlides": empty_slides},
        images,
    )


def extract_image(path: Path, assets_dir: Path | None = None) -> tuple[str, list[str], dict, list[dict]]:
    images: list[dict] = []
    if assets_dir is not None:
        record = _image_record(assets_dir, path.read_bytes(), path.stem)
        if record is not None:
            images.append(record)
    return "", [], {"images": len(images)}, images


EXTRACTORS = {
    "pdf": extract_pdf,
    "docx": extract_docx,
    "xlsx": extract_xlsx,
    "pptx": extract_pptx,
    "png": extract_image,
    "jpg": extract_image,
    "jpeg": extract_image,
    "webp": extract_image,
}


def main() -> int:
    if len(sys.argv) not in (3, 5):
        sys.stderr.write("usage: extract_text.py <pdf|docx|xlsx|pptx|png|jpg|jpeg|webp> <path> [--assets-dir <dir>]\n")
        return 2
    extension = sys.argv[1].lower().lstrip(".")
    path = Path(sys.argv[2])
    extractor = EXTRACTORS.get(extension)
    if extractor is None:
        sys.stderr.write(f"unsupported extension: {extension}\n")
        return 2
    try:
        assets_dir = None
        if len(sys.argv) == 5:
            if sys.argv[3] != "--assets-dir":
                sys.stderr.write(f"unknown option: {sys.argv[3]}\n")
                return 2
            assets_dir = Path(sys.argv[4])
            assets_dir.mkdir(parents=True, exist_ok=True)
        text, warnings, meta, images = extractor(path, assets_dir)
    except Exception as error:
        sys.stderr.write(f"{type(error).__name__}: {error}\n")
        return 1
    json.dump(
        {"text": text, "warnings": warnings, "meta": meta, "images": images},
        sys.stdout,
        ensure_ascii=False,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
