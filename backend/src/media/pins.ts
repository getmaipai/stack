// MEDIA-STACK-01: the media service's pinned tools. ffmpeg and ffprobe are
// one verified archive per platform (fetched on demand through the Stack's
// download machinery, checksummed, kept under data/engines/ffmpeg/<tag>);
// yt-dlp is a hashed PyPI requirements file synced into a uv environment
// (data/engines/yt-dlp/<version>/venv), the same recipe as the image tools
// and FileTube's precedent. Nothing here fetches a thing by itself.
//
// Why jellyfin-ffmpeg for ffmpeg and ffprobe. The Stack needs both tools
// from a static build with a clear licence, published where the Stack
// already trusts downloads (GitHub releases, which GitHub itself digests).
// Candidates read on 2026-10-17: eugeneware/ffmpeg-static ships raw
// binaries but they are built with `--enable-nonfree`, which no licence lets
// anyone redistribute; the macOS static builds on other hosts need a second
// download host on the privacy page. jellyfin-ffmpeg publishes portable
// builds for macOS arm64 and x64 and Linux arm64 and x64, one archive each
// with both tools, built `--enable-gpl --enable-version3` and no nonfree
// (libx264 and the native AAC encoder, which is what media.transcode
// needs), GPL-3.0-or-later. The Stack only runs them as subprocesses and
// ships no copy, so the licence asks nothing of MaiPai beyond naming it.
import type { EngineBinaryPin } from "@/lib/engineCatalog";
import darwinArm64Requirements from "./yt-dlp.darwin-arm64.requirements.txt" with { type: "file" };
import linuxArm64Requirements from "./yt-dlp.linux-arm64.requirements.txt" with { type: "file" };
import linuxX64Requirements from "./yt-dlp.linux-x64.requirements.txt" with { type: "file" };
import shazamSignatureRequirements from "./shazamio-core.requirements.txt" with { type: "file" };

export const FFMPEG_NAME = "ffmpeg";
export const FFMPEG_TAG = "v8.1.3-1";
export const FPCALC_NAME = "fpcalc";
export const FPCALC_TAG = "v1.6.2";
export const BGUTIL_POT_NAME = "bgutil-pot";
export const BGUTIL_POT_TAG = "v0.8.1";
export const YT_DLP_NAME = "yt-dlp";
export const YT_DLP_VERSION = "2026.08.19";
export const NODE_RUNTIME_NAME = "node-runtime";
export const NODE_RUNTIME_VERSION = "v24.24.0";
export const NODE_RUNTIME_APPROX_BYTES = 58_536_341;
/** Disk plan sizes: the yt-dlp environment is an estimate, the token maker is its largest pinned binary. */
export const YT_DLP_APPROX_BYTES = 40_000_000;
export const BGUTIL_POT_APPROX_BYTES = 54_147_304;
export const SHAZAM_SIGNATURE_NAME = "shazam-signature";
export const SHAZAM_SIGNATURE_VERSION = "2.0.0";

const release = `https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/${FFMPEG_TAG}`;
function ffmpegPin(platform: "darwin" | "linux", arch: "arm64" | "x64", asset: string, sha256: string, bytes: number, verified: boolean): EngineBinaryPin {
  const label = `${platform === "darwin" ? "macOS" : "Linux"} ${arch}`;
  return {
    id: `ffmpeg-${FFMPEG_TAG}-${platform}-${arch}`, name: FFMPEG_NAME, tag: FFMPEG_TAG, platform, arch, tool: "ffmpeg", requiresNvidia: false,
    label: `ffmpeg and ffprobe 8.1.3 (jellyfin-ffmpeg portable GPL build, ${label})`, docsUrl: "https://github.com/jellyfin/jellyfin-ffmpeg",
    archive: { label: `jellyfin-ffmpeg 8.1.3-1 (${label})`, url: `${release}/${asset}`, sha256, approxBytes: bytes },
    verified,
  };
}

/** One archive per platform holding both `ffmpeg` and `ffprobe`. sha256 and size are GitHub's own digest of the release asset; the macOS arm64 one was also downloaded, hashed and run on 2026-10-17 (verified), the others are not yet run. */
export const FFMPEG_PINS: EngineBinaryPin[] = [
  ffmpegPin("darwin", "arm64", "jellyfin-ffmpeg_8.1.3-1_portable_macarm64-gpl.tar.xz", "22445d7299742749ad2eeb9ce87963d50def0357e45b3e6c7b69987c8365dbf6", 32_902_204, true),
  ffmpegPin("darwin", "x64", "jellyfin-ffmpeg_8.1.3-1_portable_mac64-gpl.tar.xz", "cb2b5c154d49a6b6bfe29fa6c16510e85dcbf60b805764121a167b093d4bb6fb", 37_952_072, false),
  ffmpegPin("linux", "x64", "jellyfin-ffmpeg_8.1.3-1_portable_linux64-gpl.tar.xz", "b86dc023c64a5a9a410e6e3a938a970460214fae78f31c1553c9f88f1c289b6a", 60_368_340, false),
  ffmpegPin("linux", "arm64", "jellyfin-ffmpeg_8.1.3-1_portable_linuxarm64-gpl.tar.xz", "7bc8e8d0986f7f4693f63e9728570f671f07b6e21c05d5465dd7ce461d1631dc", 54_137_808, false),
];

export function ffmpegPinFor(platform = process.platform, arch = process.arch): EngineBinaryPin | null {
  return FFMPEG_PINS.find((pin) => pin.platform === platform && pin.arch === arch) ?? null;
}

const fpcalcRelease = `https://github.com/acoustid/chromaprint/releases/download/${FPCALC_TAG}`;
function fpcalcPin(platform: "darwin" | "linux", arch: "arm64" | "x64", asset: string, sha256: string, bytes: number, verified: boolean): EngineBinaryPin {
  const label = `${platform === "darwin" ? "macOS" : "Linux"} ${arch}`;
  return {
    id: `fpcalc-${FPCALC_TAG}-${platform}-${arch}`, name: FPCALC_NAME, tag: FPCALC_TAG, platform, arch, tool: "fpcalc", requiresNvidia: false,
    label: `fpcalc 1.6.2 (Chromaprint, ${label})`, docsUrl: "https://github.com/acoustid/chromaprint",
    archive: { label: `Chromaprint fpcalc 1.6.2 (${label})`, url: `${fpcalcRelease}/${asset}`, sha256, approxBytes: bytes },
    verified,
  };
}

/** One archive per platform holding fpcalc. The macOS arm64 archive was downloaded, hashed and run; the other release assets are pinned but not yet verified locally. */
export const FPCALC_PINS: EngineBinaryPin[] = [
  fpcalcPin("darwin", "arm64", "chromaprint-fpcalc-1.6.2-macos-arm64.tar.gz", "f3bc56cb42d89a01237bb3f3629329e4ec75f7c1b0217acf6e9bf952ac47979b", 1_322_220, true),
  fpcalcPin("darwin", "x64", "chromaprint-fpcalc-1.6.2-macos-x86_64.tar.gz", "5f7b21964163e9e1719ca76d89e71873e2bdba87e9c01d1bcb06da67132da2bb", 1_376_075, false),
  fpcalcPin("linux", "x64", "chromaprint-fpcalc-1.6.2-linux-x86_64.tar.gz", "c968ad4a0821592a79b158fb2e1f46cbe0a22a0a1dbc0743c67d68e75d15d2bb", 2_398_043, false),
  fpcalcPin("linux", "arm64", "chromaprint-fpcalc-1.6.2-linux-arm64.tar.gz", "3aa1498126ed272d805bc9d081c77965c9e1e1a0891bb112c13b56ef2ad47bad", 1_408_792, false),
];

export function fpcalcPinFor(platform = process.platform, arch = process.arch): EngineBinaryPin | null {
  return FPCALC_PINS.find((pin) => pin.platform === platform && pin.arch === arch) ?? null;
}

const potRelease = `https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs/releases/download/${BGUTIL_POT_TAG}`;
function potPin(platform: "darwin" | "linux", arch: "arm64" | "x64", sha256: string, bytes: number): EngineBinaryPin {
  const asset = `bgutil-pot-${platform === "darwin" ? "macos" : "linux"}-${arch === "x64" ? "x86_64" : "aarch64"}`;
  const label = `${platform === "darwin" ? "macOS" : "Linux"} ${arch}`;
  return { id: `${BGUTIL_POT_NAME}-${BGUTIL_POT_TAG}-${platform}-${arch}`, name: BGUTIL_POT_NAME, tag: BGUTIL_POT_TAG, platform, arch, tool: BGUTIL_POT_NAME, requiresNvidia: false, label: `bgutil token provider ${BGUTIL_POT_TAG} (${label})`, docsUrl: "https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs", archive: { label: `bgutil token provider ${BGUTIL_POT_TAG} (${label})`, url: `${potRelease}/${asset}`, sha256, approxBytes: bytes, rawFileName: BGUTIL_POT_NAME }, verified: false };
}
export const BGUTIL_POT_PINS: EngineBinaryPin[] = [
  potPin("linux", "arm64", "4f4a1f681dba45e695e1c14d314517da180a1fd374afd09d634fd80ef6d0284b", 54_147_304),
  potPin("linux", "x64", "e7c264a574fa2705b6e5dc62283a8a4e80130f27b9d7e9df44e6b09aa6151a87", 50_990_856),
  potPin("darwin", "arm64", "34b83baf0a557fecaa6d67a8177e53e169c2ccf987182883a4bae289a7176883", 43_353_024),
  potPin("darwin", "x64", "0391175fa938c7fabbb8b40a40bd43182ef75af97e1dd3fab56eb23b4ac3e113", 46_407_960),
];
export function bgutilPotPinFor(platform = process.platform, arch = process.arch): EngineBinaryPin | null { return BGUTIL_POT_PINS.find((pin) => pin.platform === platform && pin.arch === arch) ?? null; }
function nodeRuntimePin(platform: "darwin" | "linux", arch: "arm64" | "x64", sha256: string, bytes: number): EngineBinaryPin {
  const label = `${platform === "darwin" ? "macOS" : "Linux"} ${arch}`;
  return { id: `${NODE_RUNTIME_NAME}-${NODE_RUNTIME_VERSION}-${platform}-${arch}`, name: NODE_RUNTIME_NAME, tag: NODE_RUNTIME_VERSION, platform, arch, tool: "bin/node", requiresNvidia: false, label: `Node.js ${NODE_RUNTIME_VERSION} (${label})`, docsUrl: "https://nodejs.org", archive: { label: `Node.js ${NODE_RUNTIME_VERSION} (${label})`, url: `https://nodejs.org/dist/${NODE_RUNTIME_VERSION}/node-${NODE_RUNTIME_VERSION}-${platform}-${arch}.tar.gz`, sha256, approxBytes: bytes }, verified: false };
}
export const NODE_RUNTIME_PINS: EngineBinaryPin[] = [
  nodeRuntimePin("darwin", "arm64", "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14", 53_188_409),
  nodeRuntimePin("linux", "arm64", "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8", 58_151_492),
  nodeRuntimePin("linux", "x64", "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937", 58_536_341),
];
export function nodeRuntimePinFor(platform = process.platform, arch = process.arch): EngineBinaryPin | null { return NODE_RUNTIME_PINS.find((pin) => pin.platform === platform && pin.arch === arch) ?? null; }
export function ytDlpRequirementsFileFor(platform = process.platform, arch = process.arch): string | null {
  if (platform === "darwin" && arch === "arm64") return darwinArm64Requirements;
  if (platform === "linux" && arch === "arm64") return linuxArm64Requirements;
  if (platform === "linux" && arch === "x64") return linuxX64Requirements;
  return null;
}
export function shazamSignatureRequirementsFileFor(platform = process.platform, arch = process.arch): string | null {
  if ((platform === "darwin" || platform === "linux") && (arch === "arm64" || arch === "x64")) return shazamSignatureRequirements;
  return null;
}

/** The licence record for every part of the service, rendered into docs/components.md and served by GET /stack/v1/media. */
export interface MediaComponent { name: string; version: string; licence: string; source: string; why: string; }
export const MEDIA_COMPONENTS: MediaComponent[] = [
  { name: "fpcalc (chromaprint)", version: "1.6.2", licence: "LGPL-2.1-or-later", source: "github.com/acoustid/chromaprint, release v1.6.2, per platform, sha256 pinned", why: "Turns a few seconds of music into a fingerprint so Home can name the song; the audio never leaves this computer, only the fingerprint goes to AcoustID" },
  { name: "shazam-signature (shazamio-core)", version: SHAZAM_SIGNATURE_VERSION, licence: "MIT", source: "pypi.org, shazamio-core==2.0.0 with every wheel hash in the requirements file, in a uv environment", why: "Turns a few seconds of music into a small signature so Home can name the song; the audio never leaves this computer, only the signature goes to Shazam" },
  { name: "ffmpeg", version: "8.1.3 (jellyfin-ffmpeg 8.1.3-1)", licence: "GPL-3.0-or-later (built with --enable-gpl --enable-version3, no nonfree parts)", source: "github.com/jellyfin/jellyfin-ffmpeg, release v8.1.3-1, portable build per platform, sha256 pinned", why: "Transcode to H.264 and AAC, thumbnails, storyboards and preview clips; the only static build with a clear licence on every platform the Stack runs on." },
  { name: "ffprobe", version: "8.1.3 (jellyfin-ffmpeg 8.1.3-1)", licence: "GPL-3.0-or-later (same archive as ffmpeg)", source: "the same archive as ffmpeg", why: "Reads duration, codecs, chapters, tags, embedded date and source URL of a file." },
  { name: "yt-dlp", version: YT_DLP_VERSION, licence: "Unlicense (public domain); its default extras: brotli MIT, certifi MPL-2.0, mutagen GPL-2.0-or-later, pycryptodomex BSD-2-Clause, requests Apache-2.0, urllib3 MIT, websockets BSD-3-Clause, yt-dlp-ejs Unlicense", source: "pypi.org, yt-dlp==2026.8.19 with every file hash in the requirements file, in a uv environment", why: "Fetches a link the person chose; FileTube's precedent." },
  { name: "bgutil token provider", version: "0.8.1", licence: "GPL-3.0", source: "github.com/jim60105/bgutil-ytdlp-pot-provider-rs, release v0.8.1, bare binary per platform, sha256 pinned", why: "Mints video-bound YouTube proof tokens through the selected egress route; downloaded on demand and run as a separate process." },
  { name: "node-runtime", version: NODE_RUNTIME_VERSION, licence: "MIT", source: "nodejs.org, release v24.24.0, archive per platform, sha256 pinned", why: "Runs yt-dlp's JavaScript challenges from the pinned runtime." },
];
