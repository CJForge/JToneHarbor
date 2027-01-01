//! Binary mono f32 at 11025 Hz in; 30 little-endian f64 values per block out.
//! Scoring, normalization, lyrics and cut selection remain in the worker.
use std::f64::consts::TAU;
use tauri::ipc::{InvokeBody, Request, Response};

const N: usize = 2048;
const HOP: usize = 512;
const FRAMES: usize = 11;

#[tauri::command]
pub async fn chorus_spectrum(request: Request<'_>) -> Result<Response, &'static str> {
    let InvokeBody::Raw(raw) = request.body() else {
        return Err("Expected binary PCM");
    };
    if raw.len() > 11025 * 4 * 16 * 60 {
        return Err("Use worker for long audio");
    }
    let bytes = raw.clone();
    tauri::async_runtime::spawn_blocking(move || extract(&bytes).map(Response::new))
        .await
        .map_err(|_| "Analysis stopped")?
}

pub fn extract(bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
    if bytes.len() % 4 != 0 {
        return Err("Incomplete PCM sample");
    }
    let blocks = bytes.len() / (4 * HOP * FRAMES);
    let mut out = Vec::with_capacity(blocks * 30 * 8);
    let window: Vec<_> = (0..N)
        .map(|i| {
            let rev = i.reverse_bits() >> (usize::BITS - N.ilog2());
            (rev, 0.5 - 0.5 * (TAU * i as f64 / N as f64).cos())
        })
        .collect();
    let roots: Vec<_> = (0..N / 2)
        .map(|i| (-TAU * i as f64 / N as f64).sin_cos())
        .collect();
    let bins: Vec<_> = (1..=N / 2)
        .filter_map(|k| {
            let hz = (k * 11025) as f64 / N as f64;
            if !(60.0..=5200.0).contains(&hz) {
                return None;
            }
            let band = (16.0 * (hz / 60.0).ln() / (5200.0_f64 / 60.0).ln()) as usize;
            let pc = (65.0..=5000.0)
                .contains(&hz)
                .then(|| (69.0 + 12.0 * (hz / 440.0).log2()).round() as usize % 12);
            Some((k, pc, band.min(15)))
        })
        .collect();
    let mut fft = vec![(0.0, 0.0); N];
    for block in 0..blocks {
        let mut row = [0.0_f64; 30]; // energy, band sum, 12 chroma, 16 texture
        for frame in 0..FRAMES {
            let start = (block * FRAMES + frame) * HOP * 4;
            let mut energy = 0.0;
            for (i, &(rev, w)) in window.iter().enumerate() {
                let pos = start + i * 4;
                let v = bytes
                    .get(pos..pos + 4)
                    .map_or(0.0, |b| f32::from_le_bytes(b.try_into().unwrap()) as f64);
                if i < HOP {
                    energy += v * v;
                }
                fft[rev] = (v * w, 0.0);
            }
            row[0] += energy / HOP as f64;
            let mut half = 1;
            while half < N {
                let step = N / (half * 2);
                for chunk in fft.chunks_exact_mut(half * 2) {
                    let (left, right) = chunk.split_at_mut(half);
                    for (j, (a, b)) in left.iter_mut().zip(right).enumerate() {
                        let (sin, cos) = roots[j * step];
                        let re = b.0 * cos - b.1 * sin;
                        let im = b.0 * sin + b.1 * cos;
                        *b = (a.0 - re, a.1 - im);
                        *a = (a.0 + re, a.1 + im);
                    }
                }
                half *= 2;
            }
            let mut total = 0.0;
            for &(k, pc, band) in &bins {
                let (re, im) = fft[k];
                let mag = (re * re + im * im).sqrt();
                if let Some(pc) = pc {
                    row[2 + pc] += mag;
                }
                row[14 + band] += mag;
                total += mag;
            }
            row[1] += total;
        }
        row[0] /= FRAMES as f64;
        for v in row {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    Ok(out)
}
