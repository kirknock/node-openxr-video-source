/**
 * A pane in the scene showing one video feed (VideoFeed), with Babylon.js:
 * the picture on an NV12 plane (nv12-material.ts), a gray back, a grab bar
 * below, L-shaped corner handles, and a pause/resume button. Moves, resizes
 * and pauses work with a controller's laser (aim, hold the trigger) and with
 * near interaction (grab the pane or a handle with the hand or controller,
 * poke the button).
 *
 * Moving: SixDofDragBehavior on the whole pane, started from the bar, the back
 * or the picture (in XR it makes them near-grabbable). Resizing: a corner
 * handle drags in the pane's plane; the pane keeps its centre and its
 * picture's aspect, and the picture scales with it. The pane's size is its
 * width in metres; its height follows the picture (rotation included).
 *
 * The picture is the newest one the feed decoded (update(), once per frame:
 * an upload only when there is a new one). While there is no fresh picture,
 * or the feed is paused, a message is shown at the pane's centre ("Waiting
 * for feed", with what the connection is doing, or "Paused") over the last
 * picture, darkened; the feed reconnects by itself (VideoPanelAPI).
 *
 * Not browser code: it draws text with the platform's canvas font
 * registration (@napi-rs/canvas GlobalFonts).
 */
import {
  Color3,
  DynamicTexture,
  Mesh,
  MeshBuilder,
  PointerDragBehavior,
  PointerEventTypes,
  Quaternion,
  SixDofDragBehavior,
  StandardMaterial,
  Texture,
  Vector3,
  type AbstractMesh,
  type IPointerEvent,
  type Nullable,
  type Observer,
  type PointerInfo,
  type Scene,
} from "@babylonjs/core";
import { GlobalFonts } from "@napi-rs/canvas";
import { Nv12Material } from "./nv12-material.js";
import type { VideoFeed } from "./video-feed.js";

export interface VideoPaneOptions {
  /** Shown on the pane's message and in the log. */
  title: string;
  /** World position of the pane's centre. */
  position: Vector3;
  /** World orientation (default: facing a user who looks along +Z). */
  rotation?: Quaternion;
  /** Width in metres (default 0.8). */
  width?: number;
  /** The picture's aspect until the first picture arrives (width / height, default 16:9). */
  aspect?: number;
  /** Font for the messages, relative to the working directory (default assets/fonts/DejaVuSans-Bold.ttf). */
  fontPath?: string;
}

/** Where the pane is: as VideoPaneConfigEntry.pose stores it. */
export interface VideoPanePose {
  position: Vector3;
  rotation: Quaternion;
  width: number;
}

const FONT_FAMILY = "VideoPaneFont";
const BACK_OFFSET = 0.002;
const MESSAGE_OFFSET = -0.002;
const MIN_WIDTH = 0.15;
const MAX_WIDTH = 5;
const BAR_WIDTH = 0.3;
const BAR_RADIUS = 0.018;
const BAR_GAP = 0.05;
const BUTTON_SIZE = 0.06;
const HANDLE_ARM = 0.1;
const HANDLE_THICKNESS = 0.03;
const HANDLE_DEPTH = 0.012;
/** A picture older than this counts as no feed. */
const STALE_MS = 1000;
const MESSAGE_TEXTURE = { width: 1024, height: 256 };
const BUTTON_TEXTURE = 128;

const BACK_COLOR = new Color3(0.2, 0.2, 0.22);
const IDLE_COLOR = new Color3(0.8, 0.8, 0.8);
const ACTIVE_COLOR = new Color3(0.15, 0.55, 1);

function unlitMaterial(name: string, scene: Scene, color: Color3): StandardMaterial {
  const material = new StandardMaterial(name, scene);
  material.disableLighting = true;
  material.diffuseColor = Color3.Black();
  material.specularColor = Color3.Black();
  material.emissiveColor = color;
  return material;
}

type Ctx2D = ReturnType<DynamicTexture["getContext"]> & { textBaseline: string; textAlign: string };

export class VideoPane {
  readonly title: string;
  private readonly scene: Scene;
  private readonly root: Mesh;
  private readonly back: Mesh;
  private readonly picture: Mesh;
  private readonly nv12: Nv12Material;
  private readonly message: Mesh;
  private readonly messageTexture: DynamicTexture;
  private readonly button: Mesh;
  private readonly buttonTexture: DynamicTexture;
  private readonly bar: Mesh;
  private readonly materials: StandardMaterial[] = [];
  private readonly idleMaterial: StandardMaterial;
  private readonly activeMaterial: StandardMaterial;
  private readonly handles: Array<{ mesh: Mesh; signX: number; signY: number; drag: PointerDragBehavior }> = [];
  private readonly moveDrag: SixDofDragBehavior;
  private pointerObserver: Nullable<Observer<PointerInfo>> = null;
  private readonly hovered = new Map<number, AbstractMesh>();
  private readonly dragged = new Set<AbstractMesh>();

  private width: number;
  private aspect: number;
  private lastPictureAt = 0;
  private shownMessage = "";
  private buttonLabel = "";
  private lastButtonPress = 0;
  private disposed = false;
  /** Called when the user moved or resized the pane (drag end). */
  onPoseChanged: (() => void) | null = null;

  constructor(
    scene: Scene,
    readonly feed: VideoFeed,
    options: VideoPaneOptions,
  ) {
    this.scene = scene;
    this.title = options.title;
    this.width = options.width ?? 0.8;
    this.aspect = options.aspect ?? 16 / 9;
    const fontPath = options.fontPath ?? "assets/fonts/DejaVuSans-Bold.ttf";
    if (!GlobalFonts.has(FONT_FAMILY) && GlobalFonts.registerFromPath(fontPath, FONT_FAMILY) === null) {
      console.warn(`[pane] cannot load the font ${fontPath}; the text uses the system's`);
    }

    this.root = new Mesh(`videoPane ${this.title}`, scene);
    this.root.position.copyFrom(options.position);
    this.root.rotationQuaternion = (options.rotation ?? Quaternion.Identity()).clone();

    const backMaterial = this.track(unlitMaterial("videoPaneBack", scene, BACK_COLOR));
    backMaterial.backFaceCulling = false;
    this.back = MeshBuilder.CreatePlane("videoPaneBack", { size: 1 }, scene);
    this.back.material = backMaterial;
    this.back.position.z = BACK_OFFSET;
    this.back.parent = this.root;

    this.nv12 = new Nv12Material(scene);
    this.picture = MeshBuilder.CreatePlane("videoPanePicture", { size: 1 }, scene);
    this.picture.material = this.nv12.material;
    this.picture.parent = this.root;
    this.picture.isVisible = false;

    this.messageTexture = new DynamicTexture("videoPaneMessage", MESSAGE_TEXTURE, scene, true, Texture.TRILINEAR_SAMPLINGMODE);
    this.messageTexture.hasAlpha = true;
    const messageMaterial = this.track(unlitMaterial("videoPaneMessage", scene, Color3.Black()));
    messageMaterial.emissiveTexture = this.messageTexture;
    messageMaterial.opacityTexture = this.messageTexture;
    this.message = MeshBuilder.CreatePlane("videoPaneMessage", { width: 1, height: MESSAGE_TEXTURE.height / MESSAGE_TEXTURE.width }, scene);
    this.message.material = messageMaterial;
    this.message.position.z = MESSAGE_OFFSET;
    this.message.parent = this.root;
    this.message.isPickable = false;

    this.idleMaterial = this.track(unlitMaterial("videoPaneControl", scene, IDLE_COLOR));
    this.activeMaterial = this.track(unlitMaterial("videoPaneControlActive", scene, ACTIVE_COLOR));

    this.bar = MeshBuilder.CreateCapsule("videoPaneBar", { radius: BAR_RADIUS, height: BAR_WIDTH, orientation: Vector3.Right() }, scene);
    this.bar.material = this.idleMaterial;
    this.bar.parent = this.root;

    this.buttonTexture = new DynamicTexture("videoPaneButton", { width: BUTTON_TEXTURE, height: BUTTON_TEXTURE }, scene, true);
    const buttonMaterial = this.track(unlitMaterial("videoPaneButton", scene, Color3.Black()));
    buttonMaterial.emissiveTexture = this.buttonTexture;
    this.button = MeshBuilder.CreateBox("videoPaneButton", { width: BUTTON_SIZE, height: BUTTON_SIZE, depth: 0.012 }, scene);
    this.button.material = buttonMaterial;
    this.button.parent = this.root;
    this.button.isNearPickable = true;

    this.moveDrag = new SixDofDragBehavior();
    this.moveDrag.draggableMeshes = [this.bar, this.back, this.picture];
    this.moveDrag.onDragStartObservable.add(() => this.dragged.add(this.root));
    this.moveDrag.onDragEndObservable.add(() => {
      this.dragged.delete(this.root);
      this.refreshHighlights();
      this.onPoseChanged?.();
    });
    this.root.addBehavior(this.moveDrag);
    for (const [signX, signY] of [[-1, 1], [1, 1], [-1, -1], [1, -1]] as const) this.handles.push(this.createHandle(signX, signY));

    this.pointerObserver = scene.onPointerObservable.add((info) => this.onPointer(info), PointerEventTypes.POINTERMOVE | PointerEventTypes.POINTERDOWN);
    this.layout();
    this.drawButton();
    this.refresh(performance.now());
  }

  get paused(): boolean {
    return this.feed.isPaused;
  }

  pause(): void {
    this.feed.pause();
    this.drawButton();
    this.refresh(performance.now());
  }

  resume(): void {
    this.feed.resume();
    this.drawButton();
    this.refresh(performance.now());
  }

  /** Where the pane is now (a copy). */
  getPose(): VideoPanePose {
    return { position: this.root.position.clone(), rotation: this.root.rotationQuaternion!.clone(), width: this.width };
  }

  setPose(pose: VideoPanePose): void {
    this.root.position.copyFrom(pose.position);
    this.root.rotationQuaternion!.copyFrom(pose.rotation);
    this.width = this.clampWidth(pose.width);
    this.layout();
  }

  /** Once per rendered frame: shows the feed's newest picture, if there is one, and the message if needed. */
  update(now = performance.now()): void {
    if (this.disposed) return;
    const frame = this.feed.latestFrame();
    if (frame !== null) {
      this.nv12.upload(frame);
      this.lastPictureAt = now;
      if (!this.picture.isVisible) this.picture.isVisible = true;
      const { width, height } = this.nv12.uprightSize;
      const aspect = width / height;
      if (Math.abs(aspect - this.aspect) > 1e-3) {
        this.aspect = aspect;
        this.layout();
      }
    }
    this.refresh(now);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scene.onPointerObservable.remove(this.pointerObserver);
    this.root.removeBehavior(this.moveDrag);
    for (const handle of this.handles) handle.mesh.removeBehavior(handle.drag);
    this.root.dispose(false, false);
    this.nv12.dispose();
    this.messageTexture.dispose();
    this.buttonTexture.dispose();
    for (const material of this.materials) material.dispose();
  }

  private track(material: StandardMaterial): StandardMaterial {
    this.materials.push(material);
    return material;
  }

  /** The message to show now, or "" when the picture is live. */
  private currentMessage(now: number): string {
    if (this.feed.isPaused) return "Paused";
    const status = this.feed.status;
    const fresh = this.lastPictureAt > 0 && now - this.lastPictureAt < STALE_MS;
    if (status.link === "streaming" && fresh) return "";
    return `Waiting for feed\n${status.message}`;
  }

  private refresh(now: number): void {
    const message = this.currentMessage(now);
    this.nv12.setDimmed(message !== "");
    if (message === this.shownMessage) return;
    this.shownMessage = message;
    this.message.isVisible = message !== "";
    if (message !== "") this.drawMessage(message);
  }

  private drawMessage(message: string): void {
    const { width, height } = MESSAGE_TEXTURE;
    const ctx = this.messageTexture.getContext() as Ctx2D;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const [headline = "", detail = ""] = message.split("\n");
    this.fitText(ctx, headline, 72, width / 2, detail === "" ? height / 2 : height * 0.36, width - 48);
    ctx.fillStyle = "#c8d4e3";
    if (detail !== "") this.fitText(ctx, `${this.title}: ${detail}`, 34, width / 2, height * 0.72, width - 48);
    this.messageTexture.update();
  }

  /** Draws one centred line, shrinking the font when it would not fit. */
  private fitText(ctx: Ctx2D, text: string, px: number, x: number, y: number, maxWidth: number): void {
    ctx.font = `bold ${px}px ${FONT_FAMILY}`;
    const measured = ctx.measureText(text).width;
    if (measured > maxWidth) ctx.font = `bold ${Math.max(12, Math.floor((px * maxWidth) / measured))}px ${FONT_FAMILY}`;
    ctx.fillText(text, x, y);
  }

  private drawButton(): void {
    const label = this.feed.isPaused ? "play" : "pause";
    if (label === this.buttonLabel) return;
    this.buttonLabel = label;
    const s = BUTTON_TEXTURE;
    const ctx = this.buttonTexture.getContext() as Ctx2D;
    ctx.fillStyle = "#2b3442";
    ctx.fillRect(0, 0, s, s);
    ctx.fillStyle = "#ffffff";
    if (label === "play") {
      ctx.beginPath();
      ctx.moveTo(s * 0.36, s * 0.26);
      ctx.lineTo(s * 0.74, s * 0.5);
      ctx.lineTo(s * 0.36, s * 0.74);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.fillRect(s * 0.3, s * 0.26, s * 0.14, s * 0.48);
      ctx.fillRect(s * 0.56, s * 0.26, s * 0.14, s * 0.48);
    }
    this.buttonTexture.update();
  }

  private createHandle(signX: number, signY: number): { mesh: Mesh; signX: number; signY: number; drag: PointerDragBehavior } {
    const overlap = HANDLE_ARM / 2 - HANDLE_THICKNESS;
    const across = MeshBuilder.CreateBox("videoPaneHandleArm", { width: HANDLE_ARM, height: HANDLE_THICKNESS, depth: HANDLE_DEPTH }, this.scene);
    across.position.set(-signX * overlap, signY * (HANDLE_THICKNESS / 2), 0);
    const along = MeshBuilder.CreateBox("videoPaneHandleArm", { width: HANDLE_THICKNESS, height: HANDLE_ARM, depth: HANDLE_DEPTH }, this.scene);
    along.position.set(signX * (HANDLE_THICKNESS / 2), -signY * overlap, 0);
    const mesh = Mesh.MergeMeshes([across, along], true);
    if (mesh === null) throw new Error("VideoPane: could not build a resize handle");
    mesh.name = `videoPaneHandle${signY > 0 ? "Top" : "Bottom"}${signX > 0 ? "Right" : "Left"}`;
    mesh.material = this.idleMaterial;
    mesh.parent = this.root;
    mesh.isNearGrabbable = true;

    // Drags in the pane's own plane (its local z), however the pane is turned.
    const drag = new PointerDragBehavior({ dragPlaneNormal: Vector3.Backward() });
    drag.useObjectOrientationForDragging = true;
    drag.moveAttached = false;
    drag.updateDragPlane = false;
    let startWidth = this.width;
    let startSpread = 1;
    drag.onDragStartObservable.add((event) => {
      this.dragged.add(mesh);
      startWidth = this.width;
      startSpread = this.spreadFromCenter(event.dragPlanePoint);
    });
    drag.onDragObservable.add((event) => {
      this.width = this.clampWidth((startWidth * this.spreadFromCenter(event.dragPlanePoint)) / startSpread);
      this.layout();
    });
    drag.onDragEndObservable.add(() => {
      this.dragged.delete(mesh);
      this.refreshHighlights();
      this.onPoseChanged?.();
    });
    mesh.addBehavior(drag);
    return { mesh, signX, signY, drag };
  }

  /** How far a world point is from the pane's centre, relative to the pane's shape. */
  private spreadFromCenter(worldPoint: Vector3): number {
    this.root.computeWorldMatrix(true);
    const local = Vector3.TransformCoordinates(worldPoint, this.root.getWorldMatrix().clone().invert());
    return Math.max(Math.abs(local.x) / this.width + Math.abs(local.y) / (this.width / this.aspect), 1e-6);
  }

  private clampWidth(width: number): number {
    const minWidth = Math.max(MIN_WIDTH, MIN_WIDTH * this.aspect);
    const maxWidth = Math.min(MAX_WIDTH, MAX_WIDTH * this.aspect);
    return Math.min(Math.max(width, minWidth), maxWidth);
  }

  /** Sizes the planes and places the controls; the root, so the centre, never moves. */
  private layout(): void {
    const width = this.width;
    const height = width / this.aspect;
    this.back.scaling.set(width + 0.02, height + 0.02, 1);
    this.picture.scaling.set(width, height, 1);
    // The message keeps its own proportions: as wide as the pane, up to 1.2 m.
    const messageWidth = Math.min(width * 0.9, 1.2);
    this.message.scaling.set(messageWidth, messageWidth, 1);
    this.bar.position.set(0, -(height / 2 + BAR_GAP), 0);
    this.button.position.set(BAR_WIDTH / 2 + BUTTON_SIZE, -(height / 2 + BAR_GAP), 0);
    for (const { mesh, signX, signY } of this.handles) mesh.position.set((signX * width) / 2, (signY * height) / 2, 0);
  }

  private onPointer(info: PointerInfo): void {
    const picked = info.pickInfo?.pickedMesh ?? null;
    const pointerId = (info.event as IPointerEvent).pointerId;
    if (info.type === PointerEventTypes.POINTERDOWN) {
      if (picked === this.button) this.toggle();
      return;
    }
    if (picked === null || !picked.isDescendantOf(this.root)) this.hovered.delete(pointerId);
    else this.hovered.set(pointerId, picked);
    this.refreshHighlights();
  }

  private toggle(): void {
    // A poke and a trigger can both press within one gesture; one toggle per 300 ms.
    const now = performance.now();
    if (now - this.lastButtonPress < 300) return;
    this.lastButtonPress = now;
    if (this.feed.isPaused) this.resume();
    else this.pause();
    console.log(`[pane] ${this.title}: ${this.feed.isPaused ? "paused" : "resumed"}`);
  }

  /** Blue for the control under a laser or being dragged; the pane's planes stand for its bar. */
  private refreshHighlights(): void {
    const active = (mesh: AbstractMesh): boolean => [...this.hovered.values()].includes(mesh) || this.dragged.has(mesh);
    for (const { mesh } of this.handles) mesh.material = active(mesh) ? this.activeMaterial : this.idleMaterial;
    const barActive = active(this.bar) || active(this.picture) || active(this.back) || this.dragged.has(this.root);
    this.bar.material = barActive ? this.activeMaterial : this.idleMaterial;
  }
}
