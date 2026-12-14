// backend/utils/faceMatch.js
// Face match for mobile/web check-in selfies (silent mode from 2026-12-14).
//
// Runs fully on this server -- no photo leaves the network:
//   1. YuNet (OpenCV Zoo, MIT) finds the faces and 5 landmarks per face.
//   2. The largest face is aligned to the standard 112x112 template
//      (similarity transform on the 5 landmarks, as OpenCV's
//      FaceRecognizerSF::alignCrop does).
//   3. SFace (OpenCV Zoo, Apache 2.0) turns it into a 128-number face code.
//      The code of the mirrored crop is added in, so a mirrored front-camera
//      photo and an unmirrored one give the same code.
//   4. Two codes are compared with cosine similarity (1 = identical;
//      OpenCV's suggested "same person" line is 0.363 -- ours is set from
//      our own data during silent mode).
//
// Model files (and, on the Windows app server, the VC++ runtime DLLs
// vcruntime140, vcruntime140_1, msvcp140, msvcp140_1, msvcp140_atomic_wait)
// are not in git: they live in FACE_MODELS_DIR, default <backend>/face-models,
// copied to the server next to the code. onnxruntime
// and sharp are loaded lazily, so the backend still starts without them.
import fs from "fs";
import path from "path";
import crypto from "crypto";

export const FACE_MODEL_VERSION = "yunet2023mar+sface2021dec+flip";
const MODELS_DIR = process.env.FACE_MODELS_DIR || path.resolve(process.cwd(), "face-models");
const DET_MODEL = path.join(MODELS_DIR, "face_detection_yunet_2023mar.onnx");
const REC_MODEL = path.join(MODELS_DIR, "face_recognition_sface_2021dec.onnx");

const DET_SIZE = 640;          // YuNet input (fixed in this model file)
const WORK_MAX = 1280;         // longest side of the photo we align from
const DET_MIN_SCORE = 0.6;     // keep faces at or above this confidence
const NMS_IOU = 0.3;
const DARK_BRIGHTNESS = 25;    // mean 0..255 below this = black/dark photo

// ArcFace/SFace 112x112 landmark template: right eye, left eye, nose,
// right mouth corner, left mouth corner (as seen in the photo: left, right).
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

let enginePromise = null;

export function faceModelsPresent() {
    return fs.existsSync(DET_MODEL) && fs.existsSync(REC_MODEL);
}

async function engine() {
    if (!enginePromise) {
        enginePromise = (async () => {
            // Windows: the Visual C++ runtime DLLs onnxruntime needs (vcruntime140*,
            // msvcp140*) sit next to the models -- the app server has no VC++
            // redistributable installed (app-local copy, 2026-12-14).
            if (process.platform === "win32" && !String(process.env.PATH).includes(MODELS_DIR)) {
                process.env.PATH = `${MODELS_DIR};${process.env.PATH}`;
            }
            const ort = await import("onnxruntime-node");
            const sharp = (await import("sharp")).default;
            const opts = { logSeverityLevel: 3, intraOpNumThreads: 2 };
            const det = await ort.InferenceSession.create(DET_MODEL, opts);
            const rec = await ort.InferenceSession.create(REC_MODEL, opts);
            return { ort, sharp, det, rec };
        })().catch((err) => { enginePromise = null; throw err; });
    }
    return enginePromise;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function iou(a, b) {
    const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

// YuNet output decoding (OpenCV FaceDetectorYNImpl::postProcess).
function decodeYuNet(out) {
    const faces = [];
    for (const stride of [8, 16, 32]) {
        const cols = DET_SIZE / stride, rows = DET_SIZE / stride;
        const cls = out[`cls_${stride}`].data, obj = out[`obj_${stride}`].data;
        const bbox = out[`bbox_${stride}`].data, kps = out[`kps_${stride}`].data;
        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const i = r * cols + c;
                const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]));
                if (score < DET_MIN_SCORE) continue;
                const cx = (c + bbox[i * 4]) * stride, cy = (r + bbox[i * 4 + 1]) * stride;
                const w = Math.exp(bbox[i * 4 + 2]) * stride, h = Math.exp(bbox[i * 4 + 3]) * stride;
                const lm = [];
                for (let n = 0; n < 5; n++) lm.push([(kps[i * 10 + 2 * n] + c) * stride, (kps[i * 10 + 2 * n + 1] + r) * stride]);
                faces.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, lm });
            }
        }
    }
    faces.sort((a, b) => b.score - a.score);
    const kept = [];
    for (const f of faces) if (!kept.some((k) => iou(k, f) > NMS_IOU)) kept.push(f);
    return kept;
}

// Least-squares similarity transform src -> dst: u = a*x - b*y + tx, v = b*x + a*y + ty.
function similarity(src, dst) {
    const n = src.length;
    let msx = 0, msy = 0, mdx = 0, mdy = 0;
    for (let i = 0; i < n; i++) { msx += src[i][0]; msy += src[i][1]; mdx += dst[i][0]; mdy += dst[i][1]; }
    msx /= n; msy /= n; mdx /= n; mdy /= n;
    let num1 = 0, num2 = 0, den = 0;
    for (let i = 0; i < n; i++) {
        const sx = src[i][0] - msx, sy = src[i][1] - msy, dx = dst[i][0] - mdx, dy = dst[i][1] - mdy;
        num1 += sx * dx + sy * dy;
        num2 += sx * dy - sy * dx;
        den += sx * sx + sy * sy;
    }
    const a = num1 / den, b = num2 / den;
    return { a, b, tx: mdx - (a * msx - b * msy), ty: mdy - (b * msx + a * msy) };
}

// 112x112 aligned crop as two NCHW RGB float tensors (normal + mirrored).
function alignedTensors(rgb, W, H, lm) {
    const { a, b, tx, ty } = similarity(lm, TEMPLATE);
    const d = a * a + b * b;
    const S = 112, plane = S * S;
    const normal = new Float32Array(3 * plane), flipped = new Float32Array(3 * plane);
    for (let v = 0; v < S; v++) {
        for (let u = 0; u < S; u++) {
            const x = (a * (u - tx) + b * (v - ty)) / d;
            const y = (-b * (u - tx) + a * (v - ty)) / d;
            const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
            for (let ch = 0; ch < 3; ch++) {
                const px = (xx, yy) => (xx < 0 || yy < 0 || xx >= W || yy >= H ? 0 : rgb[(yy * W + xx) * 3 + ch]);
                const val = px(x0, y0) * (1 - fx) * (1 - fy) + px(x0 + 1, y0) * fx * (1 - fy)
                    + px(x0, y0 + 1) * (1 - fx) * fy + px(x0 + 1, y0 + 1) * fx * fy;
                normal[ch * plane + v * S + u] = val;
                flipped[ch * plane + v * S + (S - 1 - u)] = val;
            }
        }
    }
    return [normal, flipped];
}

function normalize(vec) {
    let s = 0;
    for (const x of vec) s += x * x;
    const n = Math.sqrt(s) || 1;
    return Float32Array.from(vec, (x) => x / n);
}

export function cosine(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
}

export const embeddingToBuffer = (e) => Buffer.from(e.buffer, e.byteOffset, e.byteLength);
export const bufferToEmbedding = (buf) => new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));

// Analyse one selfie file. Returns
// { status, detScore, faceCount, faceSizePx, brightness, embedding, selfieHash }.
export async function analyseSelfie(file) {
    const { ort, sharp, det, rec } = await engine();
    const bytes = await fs.promises.readFile(file);
    const selfieHash = crypto.createHash("sha256").update(bytes).digest("hex");

    // Upright (EXIF), at most WORK_MAX on the longest side.
    const work = await sharp(bytes).rotate()
        .resize({ width: WORK_MAX, height: WORK_MAX, fit: "inside", withoutEnlargement: true })
        .removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const W = work.info.width, H = work.info.height, rgb = work.data;
    let lum = 0;
    for (let i = 0; i < rgb.length; i += 3) lum += 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
    const brightness = lum / (W * H);

    // Detector input: fit inside 640x640, padded bottom/right, BGR 0..255.
    const scale = Math.min(DET_SIZE / W, DET_SIZE / H);
    const dw = Math.max(1, Math.round(W * scale)), dh = Math.max(1, Math.round(H * scale));
    const small = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).resize(dw, dh).raw().toBuffer();
    const plane = DET_SIZE * DET_SIZE;
    const detIn = new Float32Array(3 * plane);
    for (let y = 0; y < dh; y++) {
        for (let x = 0; x < dw; x++) {
            const s = (y * dw + x) * 3, o = y * DET_SIZE + x;
            detIn[o] = small[s + 2]; detIn[plane + o] = small[s + 1]; detIn[2 * plane + o] = small[s];
        }
    }
    const faces = decodeYuNet(await det.run({ [det.inputNames[0]]: new ort.Tensor("float32", detIn, [1, 3, DET_SIZE, DET_SIZE]) }));

    const base = { detScore: null, faceCount: faces.length, faceSizePx: null, brightness, embedding: null, selfieHash };
    if (!faces.length) return { ...base, status: brightness < DARK_BRIGHTNESS ? "dark" : "no_face" };

    const face = faces.reduce((m, f) => (f.w * f.h > m.w * m.h ? f : m));
    const lm = face.lm.map(([x, y]) => [x / scale, y / scale]);
    const [normal, flipped] = alignedTensors(rgb, W, H, lm);
    const feat = async (t) => (await rec.run({ [rec.inputNames[0]]: new ort.Tensor("float32", t, [1, 3, 112, 112]) }))[rec.outputNames[0]].data;
    const f1 = normalize(await feat(normal)), f2 = normalize(await feat(flipped));
    const embedding = normalize(f1.map((v, i) => v + f2[i]));

    return {
        ...base,
        status: faces.length > 1 ? "multi" : "ok",
        detScore: face.score,
        faceSizePx: Math.round(face.w / scale),
        embedding,
    };
}
