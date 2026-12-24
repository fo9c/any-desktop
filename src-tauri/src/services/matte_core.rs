//! 抠图算法（与平台无关，便于单测）。像素一律是「直通」RGBA（不预乘），输入帧已经垫在白底上、全不透明。
//!
//! 两种方法：
//! - 纯色底（solid）：插画、表情包、截图这类背景是一种颜色的图。从四边往里扩，和边框连通、颜色接近背景的像素是背景；
//!   被主体围住的大块背景色也算背景，眼白、高光这类小块保留；离背景 1–2 像素的边缘按「前景色 × a + 背景色 × (1−a)」
//!   反算出最小的 a，并把混进去的背景色去掉，黑线的抗锯齿能完整还原。
//! - 智能识别（smart）：照片、复杂背景，交给系统 Vision 出遮罩（见 matte_mac.rs），这里只负责把遮罩合成进去。

use std::collections::VecDeque;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bg {
    pub color: [u8; 3],
    /// 和背景色每个通道相差不超过它，就算背景
    pub tol: u8,
}

#[inline]
fn diff(px: &[u8], o: usize, c: [u8; 3]) -> u8 {
    let d = |i: usize| (px[o + i] as i16 - c[i] as i16).unsigned_abs() as u8;
    d(0).max(d(1)).max(d(2))
}

/// 看所有帧的四条边：同一种颜色占到 `min_share`（自动判断用 0.55）以上就认为是纯色底，同时按边上颜色的抖动程度定容差。
pub fn detect_bg(frames: &[&[u8]], w: usize, h: usize, min_share: f64) -> Option<Bg> {
    if w < 3 || h < 3 || frames.is_empty() {
        return None;
    }
    let mut border: Vec<[u8; 3]> = Vec::new();
    let step = ((2 * (w + h)) / 2000).max(1);
    for px in frames {
        let mut push = |x: usize, y: usize| {
            let o = (y * w + x) * 4;
            border.push([px[o], px[o + 1], px[o + 2]]);
        };
        for x in (0..w).step_by(step) {
            push(x, 0);
            push(x, h - 1);
        }
        for y in (1..h - 1).step_by(step) {
            push(0, y);
            push(w - 1, y);
        }
    }
    // 粗分桶（每通道 16 档）找出最多的那种颜色，再取桶内平均
    let mut hist = vec![0u32; 4096];
    let key = |c: &[u8; 3]| ((c[0] as usize >> 4) << 8) | ((c[1] as usize >> 4) << 4) | (c[2] as usize >> 4);
    for c in &border {
        hist[key(c)] += 1;
    }
    let top = (0..4096).max_by_key(|&i| hist[i])?;
    // 桶里出现次数最多的那个确切颜色（平均会被抗锯齿拉偏，比如纯白算成 254）
    let mut exact: std::collections::HashMap<[u8; 3], u32> = std::collections::HashMap::new();
    for c in border.iter().filter(|c| key(c) == top) {
        *exact.entry(*c).or_default() += 1;
    }
    let color = exact.into_iter().max_by_key(|(_, n)| *n)?.0;
    let mut near: Vec<u8> = border
        .iter()
        .map(|c| (0..3).map(|i| (c[i] as i16 - color[i] as i16).unsigned_abs() as u8).max().unwrap_or(0))
        .filter(|d| *d <= 24)
        .collect();
    if near.is_empty() || (near.len() as f64) < border.len() as f64 * min_share {
        return None;
    }
    near.sort_unstable();
    let p95 = near[(near.len() * 95 / 100).min(near.len() - 1)];
    Some(Bg { color, tol: (p95 as u16 + 2).clamp(2, 24) as u8 })
}

/// 纯色底抠图：输入一帧（白底合成后的 RGBA），输出直通 RGBA。
pub fn solid(px: &[u8], w: usize, h: usize, bg: Bg) -> Vec<u8> {
    let n = w * h;
    let is_bg_color = |k: usize| diff(px, k * 4, bg.color) <= bg.tol;
    let mut bgm = vec![false; n];
    let mut q: VecDeque<usize> = VecDeque::new();

    // 1. 从四边往里扩
    let seed = |k: usize, bgm: &mut Vec<bool>, q: &mut VecDeque<usize>| {
        if !bgm[k] && is_bg_color(k) {
            bgm[k] = true;
            q.push_back(k);
        }
    };
    for x in 0..w {
        seed(x, &mut bgm, &mut q);
        seed((h - 1) * w + x, &mut bgm, &mut q);
    }
    for y in 0..h {
        seed(y * w, &mut bgm, &mut q);
        seed(y * w + w - 1, &mut bgm, &mut q);
    }
    while let Some(k) = q.pop_front() {
        let (x, y) = (k % w, k / w);
        if x > 0 {
            seed(k - 1, &mut bgm, &mut q);
        }
        if x + 1 < w {
            seed(k + 1, &mut bgm, &mut q);
        }
        if y > 0 {
            seed(k - w, &mut bgm, &mut q);
        }
        if y + 1 < h {
            seed(k + w, &mut bgm, &mut q);
        }
    }

    // 2. 被主体围住的大块背景色（比如手臂和身体之间的空隙）也是背景；眼白、高光这类小块保留
    let hole_min = (n / 170).max(400);
    for k in components(w, h, |k| !bgm[k] && is_bg_color(k), |comp| comp.len() >= hole_min, false) {
        bgm[k] = true;
    }
    // 3. 孤立的小碎块（压缩杂点）并入背景
    let speck_max = (n / 21_600).max(8);
    for k in components(w, h, |k| !bgm[k], |comp| comp.len() < speck_max, true) {
        bgm[k] = true;
    }

    // 4. 到背景的棋盘距离（只算到 3）
    let mut dist = vec![u8::MAX; n];
    let mut q: VecDeque<usize> = VecDeque::new();
    for k in 0..n {
        if bgm[k] {
            dist[k] = 0;
            q.push_back(k);
        }
    }
    while let Some(k) = q.pop_front() {
        let d = dist[k];
        if d >= 2 {
            continue;
        }
        let (x, y) = (k % w, k / w);
        for dy in -1i32..=1 {
            for dx in -1i32..=1 {
                let (xx, yy) = (x as i32 + dx, y as i32 + dy);
                if xx < 0 || yy < 0 || xx >= w as i32 || yy >= h as i32 {
                    continue;
                }
                let kk = yy as usize * w + xx as usize;
                if dist[kk] == u8::MAX {
                    dist[kk] = d + 1;
                    q.push_back(kk);
                }
            }
        }
    }

    // 5. 输出：背景全透明；边缘按背景色反算不透明度并去掉混进来的背景色
    let mut out = vec![0u8; n * 4];
    let b = bg.color.map(|v| v as f32);
    for k in 0..n {
        if bgm[k] {
            continue;
        }
        let o = k * 4;
        let c = [px[o] as f32, px[o + 1] as f32, px[o + 2] as f32];
        if dist[k] > 2 {
            out[o..o + 3].copy_from_slice(&px[o..o + 3]);
            out[o + 3] = 255;
            continue;
        }
        let mut a: f32 = 0.0;
        for i in 0..3 {
            let t = if c[i] > b[i] {
                (c[i] - b[i]) / (255.0 - b[i]).max(1.0)
            } else {
                (b[i] - c[i]) / b[i].max(1.0)
            };
            a = a.max(t);
        }
        let a = a.clamp(0.0, 1.0);
        if a < 0.004 {
            continue;
        }
        for i in 0..3 {
            out[o + i] = (b[i] + (c[i] - b[i]) / a).round().clamp(0.0, 255.0) as u8;
        }
        out[o + 3] = (a * 255.0).round() as u8;
    }
    out
}

/// 数连通块（选中像素 `pick`，四连通或八连通），返回满足 `take` 的块里的全部像素。每个块都完整数完，不截断。
fn components(w: usize, h: usize, pick: impl Fn(usize) -> bool, take: impl Fn(&[usize]) -> bool, eight: bool) -> Vec<usize> {
    let mut hit = Vec::new();
    let n = w * h;
    let mut seen = vec![false; n];
    let mut comp: Vec<usize> = Vec::new();
    for s in 0..n {
        if seen[s] || !pick(s) {
            continue;
        }
        comp.clear();
        comp.push(s);
        seen[s] = true;
        let mut j = 0;
        while j < comp.len() {
            let k = comp[j];
            j += 1;
            let (x, y) = ((k % w) as i32, (k / w) as i32);
            for dy in -1i32..=1 {
                for dx in -1i32..=1 {
                    if (dx == 0 && dy == 0) || (!eight && dx != 0 && dy != 0) {
                        continue;
                    }
                    let (xx, yy) = (x + dx, y + dy);
                    if xx < 0 || yy < 0 || xx >= w as i32 || yy >= h as i32 {
                        continue;
                    }
                    let kk = yy as usize * w + xx as usize;
                    if !seen[kk] && pick(kk) {
                        seen[kk] = true;
                        comp.push(kk);
                    }
                }
            }
        }
        if take(&comp) {
            hit.extend_from_slice(&comp);
        }
    }
    hit
}

/// 智能识别：把 0–1 的遮罩合成进去。
pub fn apply_mask(px: &[u8], mask: &[f32]) -> Vec<u8> {
    let mut out = vec![0u8; px.len()];
    for (k, m) in mask.iter().enumerate() {
        let a = (m.clamp(0.0, 1.0) * 255.0).round() as u8;
        if a == 0 {
            continue;
        }
        let o = k * 4;
        out[o..o + 3].copy_from_slice(&px[o..o + 3]);
        out[o + 3] = a;
    }
    out
}

/// GIF 只有全透明 / 不透明两档：半透明边缘按 50% 切开。
pub fn binarize(rgba: &[u8]) -> Vec<u8> {
    let mut out = rgba.to_vec();
    for p in out.chunks_exact_mut(4) {
        if p[3] >= 128 {
            p[3] = 255;
        } else {
            p.copy_from_slice(&[0, 0, 0, 0]);
        }
    }
    out
}

/// 直通 RGBA → 预乘 RGBA（CoreGraphics 位图只收预乘）
pub fn premultiply(rgba: &[u8]) -> Vec<u8> {
    let mut out = rgba.to_vec();
    for p in out.chunks_exact_mut(4) {
        let a = p[3] as u16;
        if a < 255 {
            for i in 0..3 {
                p[i] = ((p[i] as u16 * a + 127) / 255) as u8;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 白底上画一个黑框粉心的方块，框外一圈 50% 灰（抗锯齿），框内角落一块白（眼白）
    fn sample() -> (Vec<u8>, usize, usize) {
        let (w, h) = (40, 40);
        let mut px = vec![255u8; w * h * 4];
        let mut set = |x: usize, y: usize, c: [u8; 3]| {
            let o = (y * w + x) * 4;
            px[o..o + 3].copy_from_slice(&c);
        };
        for y in 9..31 {
            for x in 9..31 {
                set(x, y, [128, 128, 128]);
            }
        }
        for y in 10..30 {
            for x in 10..30 {
                set(x, y, [0, 0, 0]);
            }
        }
        for y in 12..28 {
            for x in 12..28 {
                set(x, y, [230, 130, 140]);
            }
        }
        for y in 14..17 {
            for x in 14..17 {
                set(x, y, [255, 255, 255]);
            }
        }
        (px, w, h)
    }

    #[test]
    fn detects_white_background() {
        let (px, w, h) = sample();
        let bg = detect_bg(&[&px], w, h, 0.55).unwrap();
        assert_eq!(bg.color, [255, 255, 255]);
        assert_eq!(bg.tol, 2);
    }

    #[test]
    fn solid_keeps_inner_white_and_unmixes_edge() {
        let (px, w, h) = sample();
        let out = solid(&px, w, h, Bg { color: [255, 255, 255], tol: 2 });
        let at = |x: usize, y: usize| &out[(y * w + x) * 4..(y * w + x) * 4 + 4];
        assert_eq!(at(0, 0)[3], 0, "背景透明");
        assert_eq!(at(20, 20), &[230, 130, 140, 255], "主体不动");
        assert_eq!(at(15, 15), &[255, 255, 255, 255], "被黑框围住的小块白色保留");
        let edge = at(9, 20);
        assert!((edge[3] as i32 - 128).abs() <= 1, "抗锯齿像素约 50% 透明：{edge:?}");
        assert!(edge[0] <= 2, "去掉混进来的白，还原成黑线：{edge:?}");
    }

    #[test]
    fn no_holes_in_large_regions() {
        // 回归：大块区域不能被误判成碎块挖洞（以前数连通块时会中途截断）
        let (w, h) = (64, 64);
        let mut px = vec![255u8; w * h * 4];
        for y in 0..h {
            for x in 8..56 {
                let o = (y * w + x) * 4;
                px[o..o + 3].copy_from_slice(&[30, 30, 34]);
            }
        }
        let out = solid(&px, w, h, Bg { color: [255, 255, 255], tol: 2 });
        for y in 0..h {
            for x in 11..53 {
                assert_eq!(out[(y * w + x) * 4 + 3], 255, "({x},{y}) 被挖空");
            }
        }
    }

    #[test]
    fn photo_like_border_is_not_solid() {
        let (w, h) = (32, 32);
        let px: Vec<u8> = (0..w * h).flat_map(|k| [(k * 7 % 256) as u8, (k * 13 % 256) as u8, (k * 29 % 256) as u8, 255]).collect();
        assert!(detect_bg(&[&px], w, h, 0.55).is_none());
    }
}
