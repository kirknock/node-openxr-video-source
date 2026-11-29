/**
 * Draws NV12 pictures on a mesh: the luma plane in an R8 texture, the
 * interleaved chroma plane in an RG8 texture at half size, and a ShaderMaterial
 * that turns them into RGB (BT.709 for 720p and up, BT.601 below, limited
 * range, as phone encoders write them). The material has GLSL and WGSL
 * sources, so WebGL2 and WebGPU each run a native shader (no translation).
 *
 * Uploads replace the textures' contents in place (updateTextureData:
 * texSubImage2D on WebGL, queue.writeTexture on WebGPU); the textures are only
 * recreated when the picture size changes. Nothing is flipped on the CPU: the
 * rows go up top-first and the shader's UV transform turns them upright,
 * together with the stream's rotation (CONFIG rotation, degrees clockwise).
 *
 * On WebGL the planes go straight from the shared frame slots to GL (koffi
 * takes SharedArrayBuffer views); on WebGPU they are copied once into a
 * staging buffer first, as Dawn's bindings are not known to take shared
 * memory.
 */
import { Constants, RawTexture, ShaderLanguage, ShaderMaterial, ShaderStore, Vector2, Vector4, type InternalTexture, type Scene } from "@babylonjs/core";
import type { FrameView } from "./frame-slots.js";

const NAME = "nv12Video";

const GLSL_VERTEX = `precision highp float;
attribute vec3 position;
attribute vec2 uv;
uniform mat4 worldViewProjection;
uniform vec4 uvMatrix;
uniform vec2 uvOffset;
varying vec2 vSrc;
void main(void) {
  gl_Position = worldViewProjection * vec4(position, 1.0);
  vec2 d = vec2(uv.x, 1.0 - uv.y);
  vSrc = vec2(dot(uvMatrix.xy, d), dot(uvMatrix.zw, d)) + uvOffset;
}`;

const GLSL_FRAGMENT = `precision highp float;
uniform sampler2D yTex;
uniform sampler2D uvTex;
uniform vec4 coeffs;
uniform vec4 levels;
varying vec2 vSrc;
void main(void) {
  float y = (texture2D(yTex, vSrc).r - levels.x) * levels.y;
  vec2 c = (texture2D(uvTex, vSrc).rg - 0.5) * levels.z;
  vec3 rgb = vec3(y + coeffs.x * c.y, y - coeffs.y * c.x - coeffs.z * c.y, y + coeffs.w * c.x);
  gl_FragColor = vec4(clamp(rgb, 0.0, 1.0) * levels.w, 1.0);
}`;

const WGSL_VERTEX = `attribute position: vec3f;
attribute uv: vec2f;
uniform worldViewProjection: mat4x4f;
uniform uvMatrix: vec4f;
uniform uvOffset: vec2f;
varying vSrc: vec2f;
@vertex
fn main(input: VertexInputs) -> FragmentInputs {
  vertexOutputs.position = uniforms.worldViewProjection * vec4f(vertexInputs.position, 1.0);
  let d = vec2f(vertexInputs.uv.x, 1.0 - vertexInputs.uv.y);
  vertexOutputs.vSrc = vec2f(dot(uniforms.uvMatrix.xy, d), dot(uniforms.uvMatrix.zw, d)) + uniforms.uvOffset;
}`;

const WGSL_FRAGMENT = `var yTexSampler: sampler;
var yTex: texture_2d<f32>;
var uvTexSampler: sampler;
var uvTex: texture_2d<f32>;
uniform coeffs: vec4f;
uniform levels: vec4f;
varying vSrc: vec2f;
@fragment
fn main(input: FragmentInputs) -> FragmentOutputs {
  let y = (textureSample(yTex, yTexSampler, fragmentInputs.vSrc).r - uniforms.levels.x) * uniforms.levels.y;
  let c = (textureSample(uvTex, uvTexSampler, fragmentInputs.vSrc).rg - vec2f(0.5)) * uniforms.levels.z;
  let rgb = vec3f(y + uniforms.coeffs.x * c.y, y - uniforms.coeffs.y * c.x - uniforms.coeffs.z * c.y, y + uniforms.coeffs.w * c.x);
  fragmentOutputs.color = vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)) * uniforms.levels.w, 1.0);
}`;

/** (Cr→R, Cb→G, Cr→G, Cb→B) */
const BT709 = new Vector4(1.5748, 0.1873, 0.4681, 1.8556);
const BT601 = new Vector4(1.402, 0.344136, 0.714136, 1.772);
/** Limited range: luma 16..235, chroma 16..240. */
const LIMITED = { yOffset: 16 / 255, yScale: 255 / 219, cScale: 255 / 224 };

function registerShaders(): void {
  ShaderStore.ShadersStore[`${NAME}VertexShader`] ??= GLSL_VERTEX;
  ShaderStore.ShadersStore[`${NAME}PixelShader`] ??= GLSL_FRAGMENT;
  ShaderStore.ShadersStoreWGSL[`${NAME}VertexShader`] ??= WGSL_VERTEX;
  ShaderStore.ShadersStoreWGSL[`${NAME}PixelShader`] ??= WGSL_FRAGMENT;
}

/**
 * Where in the picture a point of the upright display is, as a 2x2 matrix and
 * an offset on (u, 1-v) (top-left origin): the picture is stored as the sensor
 * gives it, [rotation] degrees clockwise turns it upright.
 */
function uvTransform(rotation: number): { m: Vector4; o: [number, number] } {
  switch (rotation) {
    case 90:
      return { m: new Vector4(0, 1, -1, 0), o: [0, 1] };
    case 180:
      return { m: new Vector4(-1, 0, 0, -1), o: [1, 1] };
    case 270:
      return { m: new Vector4(0, -1, 1, 0), o: [1, 0] };
    default:
      return { m: new Vector4(1, 0, 0, 1), o: [0, 0] };
  }
}

/** What the upload uses of the engine (both ThinEngine and WebGPUEngine have updateTextureData). */
interface UploadEngine {
  updateTextureData(texture: InternalTexture, data: ArrayBufferView, x: number, y: number, width: number, height: number): void;
  /** WebGL only. */
  _gl?: { pixelStorei(name: number, value: number): void; UNPACK_ALIGNMENT: number };
}

export class Nv12Material {
  readonly material: ShaderMaterial;
  private yTex: RawTexture | null = null;
  private uvTex: RawTexture | null = null;
  private width = 0;
  private height = 0;
  private rotation = -1;
  private readonly webgpu: boolean;
  private staging: Uint8Array | null = null;
  private dimmed = false;

  constructor(private readonly scene: Scene) {
    registerShaders();
    const engine = scene.getEngine();
    this.webgpu = engine.isWebGPU;
    this.material = new ShaderMaterial(
      NAME,
      scene,
      { vertex: NAME, fragment: NAME },
      {
        attributes: ["position", "uv"],
        uniforms: ["worldViewProjection", "uvMatrix", "uvOffset", "coeffs", "levels"],
        samplers: ["yTex", "uvTex"],
        shaderLanguage: this.webgpu ? ShaderLanguage.WGSL : ShaderLanguage.GLSL,
      },
    );
    this.material.backFaceCulling = true;
    this.setRotation(0);
    this.setLevels(false);
  }

  /** The picture's upright size (rotation applied), 0x0 before the first picture. */
  get uprightSize(): { width: number; height: number } {
    return this.rotation === 90 || this.rotation === 270 ? { width: this.height, height: this.width } : { width: this.width, height: this.height };
  }

  get hasPicture(): boolean {
    return this.yTex !== null;
  }

  /** Shows [frame] (upload; new textures only when its size changed). */
  upload(frame: FrameView): void {
    const { width, height } = frame;
    if (width !== this.width || height !== this.height) this.allocate(width, height);
    if (frame.rotation !== this.rotation) this.setRotation(frame.rotation);
    const engine = this.scene.getEngine() as unknown as UploadEngine;
    const lumaBytes = width * height;
    let data = frame.nv12;
    if (this.webgpu) {
      if (this.staging === null || this.staging.length < data.length) this.staging = new Uint8Array(data.length);
      this.staging.set(data);
      data = this.staging.subarray(0, frame.nv12.length);
    } else {
      // Rows are tightly packed; odd half-widths would break GL's default 4-byte row alignment.
      const gl = engine._gl!;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    }
    engine.updateTextureData(this.yTex!.getInternalTexture()!, data.subarray(0, lumaBytes), 0, 0, width, height);
    engine.updateTextureData(this.uvTex!.getInternalTexture()!, data.subarray(lumaBytes), 0, 0, width >> 1, height >> 1);
  }

  /** Darkens the picture (paused, or waiting for the feed with the last picture still shown). */
  setDimmed(dimmed: boolean): void {
    if (dimmed !== this.dimmed) this.setLevels(dimmed);
  }

  dispose(): void {
    this.yTex?.dispose();
    this.uvTex?.dispose();
    this.material.dispose();
  }

  private allocate(width: number, height: number): void {
    this.yTex?.dispose();
    this.uvTex?.dispose();
    const make = (w: number, h: number, format: number): RawTexture => {
      const tex = new RawTexture(null, w, h, format, this.scene, false, false, Constants.TEXTURE_BILINEAR_SAMPLINGMODE, Constants.TEXTURETYPE_UNSIGNED_BYTE);
      tex.wrapU = Constants.TEXTURE_CLAMP_ADDRESSMODE;
      tex.wrapV = Constants.TEXTURE_CLAMP_ADDRESSMODE;
      return tex;
    };
    this.yTex = make(width, height, Constants.TEXTUREFORMAT_R);
    this.uvTex = make(width >> 1, height >> 1, Constants.TEXTUREFORMAT_RG);
    this.material.setTexture("yTex", this.yTex);
    this.material.setTexture("uvTex", this.uvTex);
    this.width = width;
    this.height = height;
    this.material.setVector4("coeffs", height >= 720 ? BT709 : BT601);
  }

  private setRotation(rotation: number): void {
    this.rotation = rotation;
    const { m, o } = uvTransform(rotation);
    this.material.setVector4("uvMatrix", m);
    this.material.setVector2("uvOffset", new Vector2(o[0], o[1]));
  }

  private setLevels(dimmed: boolean): void {
    this.dimmed = dimmed;
    this.material.setVector4("levels", new Vector4(LIMITED.yOffset, LIMITED.yScale, LIMITED.cScale, dimmed ? 0.35 : 1));
    if (!this.hasPicture) this.material.setVector4("coeffs", BT709);
  }
}
