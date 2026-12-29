//! 极简流式 PDF 写入器：每页嵌入一张 JPEG（DCTDecode），边生成边写盘。
//!
//! 导出大文档（几百页）时，前端只负责把每一页渲染成 JPEG 字节并逐页交给这里，
//! PDF 结构由后端直接写入同目录的临时文件，写完后再由调用方原子改名。
//! 全程不在内存里累积整份 PDF，也不依赖前端的 jsPDF。

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;

/// A4 页面尺寸（单位 pt，1pt = 1/72 英寸），与前端导出布局保持一致。
pub const A4_WIDTH_PT: f32 = 595.28;
pub const A4_HEIGHT_PT: f32 = 841.89;

/// 页面对象在文件中的三处偏移，finish 时用来生成交叉引用表。
struct PageRef {
    page_id: usize,
    page_offset: u64,
    content_offset: u64,
    image_offset: u64,
}

pub struct PdfBuilder {
    writer: BufWriter<File>,
    offset: u64,
    pages: Vec<PageRef>,
}

impl PdfBuilder {
    /// 创建临时 PDF 文件并写入文件头。
    pub fn create(tmp_path: &Path) -> Result<Self, String> {
        let file = File::create(tmp_path).map_err(|e| format!("创建 PDF 临时文件失败: {}", e))?;
        let mut builder = Self {
            writer: BufWriter::with_capacity(256 * 1024, file),
            offset: 0,
            pages: Vec::new(),
        };
        builder.write_bytes(b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n")?;
        Ok(builder)
    }

    fn write_bytes(&mut self, data: &[u8]) -> Result<(), String> {
        self.writer
            .write_all(data)
            .map_err(|e| format!("写入 PDF 失败: {}", e))?;
        self.offset += data.len() as u64;
        Ok(())
    }

    /// 追加一页：把一张 JPEG 铺到页面上的指定矩形里。
    ///
    /// 宽度、高度、x、y 均为 pt；`y_top_pt` 是图片顶部距页面顶部的距离，
    /// 内部会换算成 PDF 坐标系（原点在左下角）。
    pub fn add_jpeg_page(
        &mut self,
        jpeg: &[u8],
        width_pt: f32,
        height_pt: f32,
        x_pt: f32,
        y_top_pt: f32,
    ) -> Result<(), String> {
        if !(width_pt > 0.0 && height_pt > 0.0 && width_pt.is_finite() && height_pt.is_finite()) {
            return Err("页面尺寸无效".into());
        }
        let (px_width, px_height) = jpeg_dimensions(jpeg)?;
        let page_id = 3 + self.pages.len() * 3;
        let content_id = page_id + 1;
        let image_id = page_id + 2;
        let y_pt = A4_HEIGHT_PT - y_top_pt - height_pt;

        let page_offset = self.offset;
        let page = format!(
            "{page_id} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {A4_WIDTH_PT} {A4_HEIGHT_PT}] /Resources << /XObject << /Im0 {image_id} 0 R >> >> /Contents {content_id} 0 R >>\nendobj\n"
        );
        self.write_bytes(page.as_bytes())?;

        let content_offset = self.offset;
        let stream = format!(
            "q\n{width_pt:.3} 0 0 {height_pt:.3} {x_pt:.3} {y_pt:.3} cm\n/Im0 Do\nQ\n"
        );
        let content = format!(
            "{content_id} 0 obj\n<< /Length {} >>\nstream\n{stream}endstream\nendobj\n",
            stream.len()
        );
        self.write_bytes(content.as_bytes())?;

        let image_offset = self.offset;
        let image_header = format!(
            "{image_id} 0 obj\n<< /Type /XObject /Subtype /Image /Width {px_width} /Height {px_height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
            jpeg.len()
        );
        self.write_bytes(image_header.as_bytes())?;
        self.write_bytes(jpeg)?;
        self.write_bytes(b"\nendstream\nendobj\n")?;

        self.pages.push(PageRef {
            page_id,
            page_offset,
            content_offset,
            image_offset,
        });
        Ok(())
    }

    /// 写入目录、页树、交叉引用表与 trailer 并刷盘，返回文件总字节数。
    pub fn finish(mut self) -> Result<u64, String> {
        let total_objects = 2 + self.pages.len() * 3;
        let mut offsets = vec![0u64; total_objects + 1];

        offsets[1] = self.offset;
        self.write_bytes(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")?;

        let kids = self
            .pages
            .iter()
            .map(|p| format!("{} 0 R", p.page_id))
            .collect::<Vec<_>>()
            .join(" ");
        offsets[2] = self.offset;
        let pages_obj = format!(
            "2 0 obj\n<< /Type /Pages /Count {} /Kids [{}] >>\nendobj\n",
            self.pages.len(),
            kids
        );
        self.write_bytes(pages_obj.as_bytes())?;

        for page in &self.pages {
            offsets[page.page_id] = page.page_offset;
            offsets[page.page_id + 1] = page.content_offset;
            offsets[page.page_id + 2] = page.image_offset;
        }

        let xref_offset = self.offset;
        let mut xref = String::with_capacity(32 + (total_objects + 1) * 20);
        xref.push_str(&format!("xref\n0 {}\n", total_objects + 1));
        // 每条记录必须恰好 20 字节：10 位偏移 + 空格 + 5 位代号 + 空格 + 类型 + 空格 + 换行
        xref.push_str("0000000000 65535 f \n");
        for id in 1..=total_objects {
            xref.push_str(&format!("{:010} 00000 n \n", offsets[id]));
        }
        xref.push_str(&format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
            total_objects + 1,
            xref_offset
        ));
        self.write_bytes(xref.as_bytes())?;

        self.writer
            .flush()
            .map_err(|e| format!("写入 PDF 失败: {}", e))?;
        self.writer
            .get_ref()
            .sync_all()
            .map_err(|e| format!("写入 PDF 失败: {}", e))?;
        Ok(self.offset)
    }
}

/// 从 JPEG 字节里解析像素尺寸：扫描标记段，找到 SOFn 段读取宽高。
/// 浏览器 `canvas.toBlob('image/jpeg')` 生成的是标准 JPEG，这里无需完整解码。
pub fn jpeg_dimensions(data: &[u8]) -> Result<(u32, u32), String> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return Err("页面图像不是有效的 JPEG 数据".into());
    }
    let mut i = 2usize;
    while i + 3 < data.len() {
        if data[i] != 0xFF {
            i += 1;
            continue;
        }
        let mut marker = data[i + 1];
        // 跳过标记前的填充 0xFF
        while marker == 0xFF && i + 3 < data.len() {
            i += 1;
            marker = data[i + 1];
        }
        i += 2;
        if marker == 0xD8 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        // 到达图像扫描数据或文件结尾仍未见到 SOF，说明不是可解析的 JPEG
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if i + 1 >= data.len() {
            break;
        }
        let len = ((data[i] as usize) << 8) | data[i + 1] as usize;
        if len < 2 || i + len > data.len() {
            break;
        }
        let is_sof = (0xC0..=0xCF).contains(&marker)
            && marker != 0xC4
            && marker != 0xC8
            && marker != 0xCC;
        if is_sof {
            if len < 7 {
                break;
            }
            let height = ((data[i + 3] as u32) << 8) | data[i + 4] as u32;
            let width = ((data[i + 5] as u32) << 8) | data[i + 6] as u32;
            if width == 0 || height == 0 {
                return Err("页面图像尺寸无效".into());
            }
            return Ok((width, height));
        }
        i += len;
    }
    Err("无法解析页面图像的尺寸".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// 构造一个只含 SOI + SOF0 + EOI 的「最小 JPEG」，用于测试尺寸解析与 PDF 组装。
    fn fake_jpeg(width: u16, height: u16) -> Vec<u8> {
        let mut data = vec![0xFF, 0xD8];
        data.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x0B, 0x08]);
        data.extend_from_slice(&height.to_be_bytes());
        data.extend_from_slice(&width.to_be_bytes());
        data.extend_from_slice(&[0x01, 0x01, 0x11, 0x00, 0xFF, 0xD9]);
        data
    }

    #[test]
    fn parses_jpeg_dimensions() {
        let jpeg = fake_jpeg(1684, 2476);
        assert_eq!(jpeg_dimensions(&jpeg).unwrap(), (1684, 2476));
    }

    #[test]
    fn parses_real_jfif_jpeg_dimensions() {
        // 由 Pillow 生成的真实 3x2 JPEG（含 JFIF APP0 / DQT / SOF0 等标准段）
        use base64::Engine;
        let jpeg = base64::engine::general_purpose::STANDARD
            .decode("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAMDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCKiiivjz74/9k=")
            .unwrap();
        assert_eq!(jpeg_dimensions(&jpeg).unwrap(), (3, 2));
    }

    #[test]
    fn rejects_invalid_jpeg() {
        assert!(jpeg_dimensions(b"not a jpeg").is_err());
        assert!(jpeg_dimensions(&[0xFF, 0xD8, 0xFF, 0xD9]).is_err());
        // SOF 段里的宽高为 0 时也要拒绝
        assert!(jpeg_dimensions(&fake_jpeg(0, 10)).is_err());
    }

    #[test]
    fn writes_structurally_valid_pdf() {
        let dir = std::env::temp_dir().join(format!(
            "miao-pdf-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("out.pdf");

        let jpeg = fake_jpeg(1684, 2476);
        let mut builder = PdfBuilder::create(&path).unwrap();
        builder
            .add_jpeg_page(&jpeg, 523.28, 769.38, 36.0, 36.0)
            .unwrap();
        builder
            .add_jpeg_page(&jpeg, 523.28, 300.0, 36.0, 36.0)
            .unwrap();
        let total = builder.finish().unwrap();

        let bytes = fs::read(&path).unwrap();
        assert_eq!(bytes.len() as u64, total);
        assert!(bytes.starts_with(b"%PDF-1.7"));
        let text = String::from_utf8_lossy(&bytes);
        assert_eq!(text.matches("/Type /Page ").count(), 2);
        assert!(text.contains("/Count 2"));
        assert!(text.contains("/Filter /DCTDecode"));
        assert!(text.ends_with("%%EOF\n"));

        // startxref 指向的位置必须正好是交叉引用表（在原始字节上校验，避免
        // 二进制注释行被 from_utf8_lossy 替换后导致偏移错位）
        let marker = b"startxref\n";
        let start = bytes
            .windows(marker.len())
            .rposition(|window| window == marker)
            .unwrap();
        let num_start = start + marker.len();
        let num_end = num_start
            + bytes[num_start..]
                .iter()
                .position(|b| *b == b'\n')
                .unwrap();
        let xref_at: usize = std::str::from_utf8(&bytes[num_start..num_end])
            .unwrap()
            .parse()
            .unwrap();
        // 2 个页对象组共 6 个对象 + catalog + pages = 8，再加 0 号空闲对象共 9 条记录
        let xref_section = &bytes[xref_at..];
        let header = b"xref\n0 9\n";
        assert!(xref_section.starts_with(header));
        let entries = &xref_section[header.len()..];
        assert!(entries.starts_with(b"0000000000 65535 f \n"));
        // 每条 xref 记录固定 20 字节，且对象 1（Catalog）的偏移必须指向真正的对象头
        let first_offset: usize = std::str::from_utf8(&entries[20..30])
            .unwrap()
            .parse()
            .unwrap();
        assert!(bytes[first_offset..].starts_with(b"1 0 obj\n"));
        let page_offset: usize = std::str::from_utf8(&entries[60..70])
            .unwrap()
            .parse()
            .unwrap();
        assert!(bytes[page_offset..].starts_with(b"3 0 obj\n<< /Type /Page "));

        let _ = fs::remove_dir_all(&dir);
    }
}
