import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

// ============================================================
// CONFIGURATION
// ============================================================

const CONFIG = {
    camera: {
        fov: 75,
        near: 0.1,
        far: 1000,
        initialPosition: new THREE.Vector3(5, 3, 5)
    },
    lighting: {
        ambientIntensity: 3,
        directionalIntensity: 5,
        directionalPosition: new THREE.Vector3(10, 10, 10)
    },
    floor: {
        size: 1000,
        gridDivisions: 50
    },
    models: {
        emptyRoom: './model/brick_room/SINGAPORE_POLY_Floor_New.gltf',
        room: './model/interogation_room/scene.gltf',
        cctv: './model/cctv_camera/scene.gltf',
        chair: './model/chair/scene.gltf',
        table: './model/mechanical_table/scene.gltf',
        phone: './model/telephone/scene.gltf',
        cupboard: './model/cupboard/scene.gltf',
        device: './model/power_supply_device/scene.gltf'
    },
    animation: {
        selectionScale: 1.1,
        selectionDuration: 0.3,
        bounceHeight: 0.2,
        bounceSpeed: 3
    }
};

// ============================================================
// STATE MANAGEMENT
// ============================================================

class SceneState {
    constructor() {
        this.wallObjects = [];
        this.floorObjects = [];
        this.selectedObject = null;
        this.placingObject = null;
        this.placementType = null; // 'floor' | 'wall'
        this.wallMesh = null;
        this.roomFloorY = 0;
        this.roomBounds = null;
        this.originalScales = new Map();
        this.animatingObjects = new Set();
    }

    setRoomBounds(bounds) {
        this.roomBounds = bounds;
    }

    addFloorObject(obj) {
        this.floorObjects.push(obj);
    }

    addWallObject(obj) {
        this.wallObjects.push(obj);
    }

    startPlacement(obj, type) {
        this.placingObject = obj;
        this.placementType = type;
    }

    finishPlacement() {
        this.placingObject = null;
        this.placementType = null;
    }

    selectObject(obj) {
        if (this.selectedObject && this.selectedObject !== obj) {
            this.deselectObject();
        }
        this.selectedObject = obj;
    }

    deselectObject() {
        this.selectedObject = null;
    }

    isPlacing() {
        return this.placingObject !== null;
    }
}

// ============================================================
// ANIMATION MANAGER
// ============================================================

class AnimationManager {
    constructor(state) {
        this.state = state;
        this.animations = new Map();
        this.clock = new THREE.Clock();
    }

    startSelectionAnimation(object) {
        if (!object) return;

        if (!this.state.originalScales.has(object.uuid)) {
            this.state.originalScales.set(object.uuid, object.scale.clone());
        }

        const originalScale = this.state.originalScales.get(object.uuid);
        const targetScale = originalScale.clone().multiplyScalar(CONFIG.animation.selectionScale);

        this.animations.set(object.uuid, {
            object,
            type: 'selection',
            startScale: object.scale.clone(),
            targetScale,
            originalScale,
            startTime: this.clock.getElapsedTime(),
            duration: CONFIG.animation.selectionDuration,
            originalY: object.position.y
        });

        this.state.animatingObjects.add(object.uuid);
    }

    stopSelectionAnimation(object) {
        if (!object) return;

        const originalScale = this.state.originalScales.get(object.uuid);
        if (originalScale) {
            this.animations.set(object.uuid, {
                object,
                type: 'deselection',
                startScale: object.scale.clone(),
                targetScale: originalScale,
                startTime: this.clock.getElapsedTime(),
                duration: CONFIG.animation.selectionDuration,
                originalY: object.userData.baseY || object.position.y
            });
        }
    }

    update() {
        const currentTime = this.clock.getElapsedTime();

        this.animations.forEach((anim, uuid) => {
            const elapsed = currentTime - anim.startTime;
            const progress = Math.min(elapsed / anim.duration, 1);
            const eased = 1 - Math.pow(1 - progress, 3);

            anim.object.scale.lerpVectors(anim.startScale, anim.targetScale, eased);

            if (anim.type === 'selection' && progress >= 1) {
                const bounce = Math.sin(currentTime * CONFIG.animation.bounceSpeed) * CONFIG.animation.bounceHeight;
                if (anim.object.userData.floorMounted || anim.object.userData.surfaceMounted) {
                    // Track previous height to find operational delta
                    const oldY = anim.object.position.y;
                    anim.object.position.y = anim.originalY + bounce;

                    // Make child objects ride the vertical bounce waveform
                    const deltaY = anim.object.position.y - oldY;
                    this.state.floorObjects.forEach(child => {
                        if (child.userData && child.userData.parentModel === anim.object) {
                            child.position.y += deltaY;
                        }
                    });
                }
            }

            if (anim.type === 'deselection' && progress >= 1) {
                const oldY = anim.object.position.y;
                anim.object.position.y = anim.originalY;

                // Return children back down to baseline safely
                const deltaY = anim.object.position.y - oldY;
                this.state.floorObjects.forEach(child => {
                    if (child.userData && child.userData.parentModel === anim.object) {
                        child.position.y += deltaY;
                    }
                });

                this.animations.delete(uuid);
                this.state.animatingObjects.delete(uuid);
            }
        });
    }
}

// ============================================================
// BOUNDARY MANAGER
// ============================================================

class BoundaryManager {
    constructor(state) {
        this.state = state;
    }

    clampToRoomBounds(position, objectBounds) {
        if (!this.state.roomBounds) return position;

        const bounds = this.state.roomBounds;
        const halfWidth = (objectBounds.max.x - objectBounds.min.x) / 2;
        const halfDepth = (objectBounds.max.z - objectBounds.min.z) / 2;
        const margin = 0.5;

        position.x = THREE.MathUtils.clamp(
            position.x,
            bounds.min.x + halfWidth + margin,
            bounds.max.x - halfWidth - margin
        );

        position.z = THREE.MathUtils.clamp(
            position.z,
            bounds.min.z + halfDepth + margin,
            bounds.max.z - halfDepth - margin
        );

        return position;
    }

    isOnWall(point, normal) {
        return Math.abs(normal.y) < 0.1;
    }

    clampToWallBounds(position, wallMesh, objectBounds) {
        if (!wallMesh || !this.state.roomBounds) return position;

        const wallBox = new THREE.Box3().setFromObject(wallMesh);
        const bounds = this.state.roomBounds;
        const objectHeight = objectBounds.max.y - objectBounds.min.y;

        const minY = this.state.roomFloorY + objectHeight / 2 + 0.1;
        const maxY = wallBox.max.y - objectHeight / 2 - 0.1;
        position.y = THREE.MathUtils.clamp(position.y, minY, maxY);

        const cornerPadding = 0.4;
        position.x = THREE.MathUtils.clamp(position.x, bounds.min.x + cornerPadding, bounds.max.x - cornerPadding);
        position.z = THREE.MathUtils.clamp(position.z, bounds.min.z + cornerPadding, bounds.max.z - cornerPadding);

        return position;
    }
}

// ============================================================
// INPUT HANDLER
// ============================================================

class InputHandler {
    constructor(scene, camera, state, controls, animationManager, boundaryManager) {
        this.scene = scene;
        this.camera = camera;
        this.state = state;
        this.controls = controls;
        this.animationManager = animationManager;
        this.boundaryManager = boundaryManager;
        this.raycaster = new THREE.Raycaster();
        this.mouse = new THREE.Vector2();
        this.floor = null;

        this.setupEventListeners();
    }

    setFloor(floor) {
        this.floor = floor;
    }

    setupEventListeners() {
        window.addEventListener('pointerdown', (e) => this.onPointerDown(e));
        window.addEventListener('pointermove', (e) => this.onPointerMove(e));
        window.addEventListener('pointerup', () => this.onPointerUp());
        window.addEventListener('keydown', (e) => this.onKeyDown(e));
    }

    onPointerDown(event) {
        this.updateMouse(event);

        if (this.state.isPlacing()) {
            // Capture the click point where the model is finalized/dropped
            const obj = this.state.placingObject;
            let hitPoint = null;
            if (this.state.placementType === 'floor' && this.floor) {
                const hits = this.raycaster.intersectObject(this.floor);
                if (hits.length > 0) hitPoint = hits[0].point.clone();
            } else if (this.state.placementType === 'wall' && this.state.wallMesh) {
                const hits = this.raycaster.intersectObject(this.state.wallMesh);
                if (hits.length > 0) hitPoint = hits[0].point.clone();
            } else {
                const validSurfaces = [this.floor, ...this.state.floorObjects];
                const hits = this.raycaster.intersectObjects(validSurfaces, true);
                if (hits.length > 0) hitPoint = hits[0].point.clone();
            }

            if (hitPoint) {
                obj.updateMatrixWorld(true);
                obj.userData.localClickPoint = obj.worldToLocal(hitPoint);
            }

            this.state.finishPlacement();
            return;
        }

        // Check if clicking an existing floor/surface asset
        const floorHits = this.raycaster.intersectObjects(this.state.floorObjects, true);
        if (floorHits.length > 0) {
            const obj = this.findMountedParent(floorHits[0].object, 'floorMounted') ||
                this.findMountedParent(floorHits[0].object, 'surfaceMounted');
            if (obj) {
                // CAPTURE CLICK POINT: exact 3D surface mesh point clicked by cursor
                const hitPoint = floorHits[0].point.clone();
                obj.updateMatrixWorld(true);
                obj.userData.localClickPoint = obj.worldToLocal(hitPoint);

                this.selectFloorObject(obj);
                return;
            }
        }

        // Check if clicking an existing wall asset
        const wallHits = this.raycaster.intersectObjects(this.state.wallObjects, true);
        if (wallHits.length > 0) {
            const obj = this.findMountedParent(wallHits[0].object, 'wallMounted');
            if (obj) {
                // CAPTURE CLICK POINT: exact 3D wall mesh surface point clicked
                const hitPoint = wallHits[0].point.clone();
                obj.updateMatrixWorld(true);
                obj.userData.localClickPoint = obj.worldToLocal(hitPoint);

                this.selectWallObject(obj);
                return;
            }
        }

        if (this.state.selectedObject) {
            this.animationManager.stopSelectionAnimation(this.state.selectedObject);
            this.state.deselectObject();
        }
    }


    onPointerMove(event) {
        this.updateMouse(event);

        if (this.state.isPlacing()) {
            if (this.state.placementType === 'floor') this.moveFloorObject(this.state.placingObject);
            if (this.state.placementType === 'wall') this.moveWallObject(this.state.placingObject);
            if (this.state.placementType === 'surface') this.moveSurfaceObject(this.state.placingObject);
            return;
        }

        if (this.state.selectedObject) {
            if (this.state.selectedObject.userData.floorMounted) {
                this.moveFloorObject(this.state.selectedObject);
            } else if (this.state.selectedObject.userData.wallMounted) {
                this.moveWallObject(this.state.selectedObject);
            } else if (this.state.selectedObject.userData.surfaceMounted) {
                this.moveSurfaceObject(this.state.selectedObject);
            }
        }
    }

    onKeyDown(event) {
        if (event.key === 'Delete' || event.key === 'Backspace') {
            if (this.state.selectedObject) {
                this.deleteSelectedObject();
            }
        }

        if (event.key === 'Escape') {
            if (this.state.isPlacing()) {
                this.scene.remove(this.state.placingObject);
                this.state.finishPlacement();
            }
        }

        if (event.key === 'r' || event.key === 'R') {
            const selected = this.state.selectedObject;
            if (selected) {
                if (selected.userData.floorMounted || selected.userData.surfaceMounted) {
                    selected.rotation.y += Math.PI / 4;
                } else if (selected.userData.wallMounted) {
                    if (selected.userData.wallRotation === undefined) {
                        selected.userData.wallRotation = 0;
                    }
                    selected.userData.wallRotation += Math.PI / 4;
                    this.moveWallObject(selected);
                }
            }
        }
    }

    updateMouse(event) {
        const rect = this.controls.domElement.getBoundingClientRect();
        this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
        this.raycaster.setFromCamera(this.mouse, this.camera);
    }

    findMountedParent(object, mountType) {
        let current = object;
        while (current) {
            if (current.userData[mountType]) {
                return current;
            }
            current = current.parent;
        }
        return null;
    }

    selectFloorObject(obj) {
        this.state.selectObject(obj);
        this.controls.enabled = false;
        this.animationManager.startSelectionAnimation(obj);
    }

    selectWallObject(obj) {
        this.state.selectObject(obj);
        this.controls.enabled = false;
        this.animationManager.startSelectionAnimation(obj);
    }

    moveFloorObject(obj) {
        if (!this.floor) return;

        const floorHits = this.raycaster.intersectObject(this.floor);
        if (floorHits.length > 0) {
            const point = floorHits[0].point.clone();
            const objectBox = new THREE.Box3().setFromObject(obj);

            this.boundaryManager.clampToRoomBounds(point, objectBox);

            // 1. CALCULATE MOVEMENT DELTA BEFORE UPDATING POSITION
            const deltaX = point.x - obj.position.x;
            const deltaZ = point.z - obj.position.z;

            // Update parent position
            obj.position.x = point.x;
            obj.position.z = point.z;

            // 2. MOVE ALL SURFACE CHILDREN ATTACHED TO THIS PARENT
            this.state.floorObjects.forEach(child => {
                if (child.userData && child.userData.parentModel === obj) {
                    child.position.x += deltaX;
                    child.position.z += deltaZ;
                }
            });
        }
    }

    moveSurfaceObject(obj) {
        if (!this.floor) return;

        const validSurfaces = [this.floor, ...this.state.floorObjects];
        const hits = this.raycaster.intersectObjects(validSurfaces, true);

        if (hits.length > 0) {
            for (let hit of hits) {
                const hitRoot = this.findMountedParent(hit.object, 'floorMounted') ||
                    this.findMountedParent(hit.object, 'surfaceMounted');

                if (hitRoot === obj) continue;

                const normal = hit.face.normal.clone();
                if (hit.object.matrixWorld) {
                    normal.transformDirection(hit.object.matrixWorld);
                }

                if (normal.y > 0.5 || hit.object === this.floor) {
                    const yOffset = obj.userData.yOffset || 0;
                    const targetY = hit.point.y + yOffset;

                    obj.position.x = hit.point.x;
                    obj.position.z = hit.point.z;
                    obj.position.y = targetY;

                    // 3. ESTABLISH OR CLEAR VIRTUAL ATTACHMENT BOND
                    if (hit.object === this.floor) {
                        obj.userData.parentModel = null; // Detached, sitting on floor
                    } else {
                        obj.userData.parentModel = hitRoot; // Attached to a table/surface asset
                    }

                    const activeAnimation = this.animationManager.animations.get(obj.uuid);
                    if (activeAnimation) {
                        activeAnimation.originalY = targetY;
                    }
                    break;
                }
            }
        }
    }

    moveWallObject(obj) {
        if (!this.state.wallMesh) return;

        const hits = this.raycaster.intersectObjects([this.state.wallMesh], true);

        if (hits.length > 0) {
            const hit = hits[0];
            const normal = hit.face.normal.clone();

            if (hit.object.matrixWorld) {
                normal.transformDirection(hit.object.matrixWorld);
            }

            if (obj.userData.backOffset === undefined) {
                const originalPos = obj.position.clone();
                const originalRot = obj.rotation.clone();

                obj.position.set(0, 0, 0);
                obj.rotation.set(0, 0, 0);
                obj.updateMatrixWorld(true);

                const localBox = new THREE.Box3().setFromObject(obj);
                obj.userData.backOffset = Math.abs(localBox.min.z);

                obj.position.copy(originalPos);
                obj.rotation.copy(originalRot);
                obj.updateMatrixWorld(true);
            }

            const pushOffset = obj.userData.backOffset + 0.01;
            const targetPosition = hit.point.clone().add(normal.clone().multiplyScalar(pushOffset));

            const objectBox = new THREE.Box3().setFromObject(obj);
            this.boundaryManager.clampToWallBounds(targetPosition, this.state.wallMesh, objectBox);

            obj.position.copy(targetPosition);

            const targetPoint = obj.position.clone().add(normal);
            obj.lookAt(targetPoint);

            if (obj.userData.wallRotation) {
                obj.rotateY(obj.userData.wallRotation);
            }

            const activeAnimation = this.animationManager.animations.get(obj.uuid);
            if (activeAnimation) {
                activeAnimation.originalX = obj.position.x;
                activeAnimation.originalY = obj.position.y;
                activeAnimation.originalZ = obj.position.z;
            }
        }
    }

    onPointerUp() {
        if (this.state.selectedObject) {
            this.animationManager.stopSelectionAnimation(this.state.selectedObject);
            this.state.deselectObject();
        }
        this.controls.enabled = true;
    }

    deleteSelectedObject() {
        const obj = this.state.selectedObject;
        this.scene.remove(obj);

        const floorIndex = this.state.floorObjects.indexOf(obj);
        if (floorIndex > -1) {
            this.state.floorObjects.splice(floorIndex, 1);
        }

        const wallIndex = this.state.wallObjects.indexOf(obj);
        if (wallIndex > -1) {
            this.state.wallObjects.splice(wallIndex, 1);
        }

        this.state.deselectObject();
        this.controls.enabled = true;
    }
}

// ============================================================
// SCENE MANAGER
// ============================================================

class SceneManager {
    constructor() {
        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color(0xcccccc);

        this.camera = this.createCamera();
        this.renderer = this.createRenderer();

        this.labelRenderer = new CSS2DRenderer();
        this.labelRenderer.setSize(window.innerWidth, window.innerHeight);
        this.labelRenderer.domElement.style.position = 'absolute';
        this.labelRenderer.domElement.style.top = '0px';
        this.labelRenderer.domElement.style.pointerEvents = 'none';
        document.body.appendChild(this.labelRenderer.domElement);

        this.controls = this.createControls();
        this.loader = new GLTFLoader();

        this.state = new SceneState();
        this.animationManager = new AnimationManager(this.state);
        this.boundaryManager = new BoundaryManager(this.state);
        this.inputHandler = new InputHandler(
            this.scene, this.camera, this.state, this.controls, this.animationManager, this.boundaryManager
        );
        this.activeLabels = [];
        this.floor = null;
        this.setupLighting();
        this.setupFloor();
        this.setupResizeHandler();
    }

    createCamera() {
        const camera = new THREE.PerspectiveCamera(
            CONFIG.camera.fov,
            window.innerWidth / window.innerHeight,
            CONFIG.camera.near,
            CONFIG.camera.far
        );
        camera.position.copy(CONFIG.camera.initialPosition);
        return camera;
    }

    createRenderer() {
        const renderer = new THREE.WebGLRenderer({ antialias: true });
        renderer.setSize(window.innerWidth, window.innerHeight);
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        document.body.appendChild(renderer.domElement);
        return renderer;
    }

    createControls() {
        return new OrbitControls(this.camera, this.renderer.domElement);
    }

    setupLighting() {
        const ambient = new THREE.AmbientLight(0xffffff, CONFIG.lighting.ambientIntensity);
        this.scene.add(ambient);

        const directional = new THREE.DirectionalLight(0xffffff, CONFIG.lighting.directionalIntensity);
        directional.position.copy(CONFIG.lighting.directionalPosition);
        this.scene.add(directional);
    }

    setupFloor() {
        const geometry = new THREE.PlaneGeometry(CONFIG.floor.size, CONFIG.floor.size);
        const material = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0 });

        this.floor = new THREE.Mesh(geometry, material);
        this.floor.rotation.x = -Math.PI / 2;
        this.floor.position.y = this.state.roomFloorY;

        this.scene.add(this.floor);
        this.inputHandler.setFloor(this.floor);
    }

    setupResizeHandler() {
        window.addEventListener('resize', () => {
            this.camera.aspect = window.innerWidth / window.innerHeight;
            this.camera.updateProjectionMatrix();
            this.renderer.setSize(window.innerWidth, window.innerHeight);
            this.labelRenderer.setSize(window.innerWidth, window.innerHeight);
        });
    }

    loadRoom() {
        return new Promise((resolve, reject) => {
            this.loader.load(
                CONFIG.models.room,
                (gltf) => {
                    const roomModel = gltf.scene;
                    this.scene.add(roomModel);

                    const box = new THREE.Box3().setFromObject(roomModel);
                    const center = box.getCenter(new THREE.Vector3());

                    this.state.roomFloorY = box.min.y - center.y;
                    this.floor.position.y = this.state.roomFloorY;

                    roomModel.position.sub(center);

                    const adjustedBox = new THREE.Box3().setFromObject(roomModel);
                    this.state.setRoomBounds(adjustedBox);

                    const helper = new THREE.GridHelper(700, CONFIG.floor.gridDivisions);
                    helper.position.y = this.state.roomFloorY;
                    this.scene.add(helper);

                    roomModel.traverse((child) => {
                        if (child.isMesh && child.name === 'Walls_Walls_0') {
                            this.state.wallMesh = child;
                        }
                    });

                    resolve(roomModel);
                },
                undefined,
                reject
            );
        });
    }

    addCCTV() {
        this.loader.load(CONFIG.models.cctv, (gltf) => {
            const model = gltf.scene;
            this.addHitbox(model);

            model.scale.set(10, 10, 10);
            model.userData.wallMounted = true;

            this.state.addWallObject(model);
            this.scene.add(model);

            this.addObjectLabel(model, "CCTV Camera", {
                "Status": "Active Rec",
                "Resolution": "1080p, 30fps",
                "Storage": "94% Space Left"
            });

            if (this.state.wallMesh) {
                const wallBox = new THREE.Box3().setFromObject(this.state.wallMesh);
                const wallCenter = wallBox.getCenter(new THREE.Vector3());
                model.position.copy(wallCenter);
            }

            this.state.startPlacement(model, 'wall');
        });
    }

    addChair() {
        this.loader.load(CONFIG.models.chair, (gltf) => {
            const model = gltf.scene;
            model.scale.set(10, 10, 10);
            model.userData.floorMounted = true;

            this.scene.add(model);
            this.state.addFloorObject(model);

            const chairBox = new THREE.Box3().setFromObject(model);
            const chairBottom = chairBox.min.y;
            const floorOffset = this.state.roomFloorY - chairBottom;

            model.userData.floorOffset = floorOffset;
            model.userData.baseY = this.state.roomFloorY - chairBottom;
            model.position.set(0, this.state.roomFloorY - chairBottom, -10);

            this.addObjectLabel(model, "Mechanical Table", {
                "Material": "Reinforced Steel",
                "Weight Capacity": "500 kg",
                "Asset Id": "ROOM1-TBL-04"
            });

            this.state.startPlacement(model, 'floor');
        });
    }

    addTable() {
        this.loader.load(CONFIG.models.table, (gltf) => {
            const model = gltf.scene;
            model.scale.set(50, 50, 50);
            model.userData.floorMounted = true;

            this.scene.add(model);
            this.state.addFloorObject(model);

            const chairBox = new THREE.Box3().setFromObject(model);
            const chairBottom = chairBox.min.y;
            const floorOffset = this.state.roomFloorY - chairBottom;

            model.userData.floorOffset = floorOffset;
            model.userData.baseY = this.state.roomFloorY - chairBottom;
            model.position.set(0, this.state.roomFloorY - chairBottom, -10);

            this.addObjectLabel(model, "Mechanical Table", {
                "Material": "Reinforced Steel",
                "Weight Capacity": "500 kg",
                "Asset Id": "ROOM1-TBL-04"
            });

            this.state.startPlacement(model, 'floor');
        });
    }

    addCupboard() {
        this.loader.load(CONFIG.models.cupboard, (gltf) => {
            const model = gltf.scene;
            model.scale.set(20, 20, 20);
            model.userData.floorMounted = true;

            this.scene.add(model);
            this.state.addFloorObject(model);

            const chairBox = new THREE.Box3().setFromObject(model);
            const chairBottom = chairBox.min.y;
            const floorOffset = this.state.roomFloorY - chairBottom;

            model.userData.floorOffset = floorOffset;
            model.userData.baseY = this.state.roomFloorY - chairBottom;
            model.position.set(0, this.state.roomFloorY - chairBottom, -10);

            this.addObjectLabel(model, "Mechanical Table", {
                "Material": "Reinforced Steel",
                "Weight Capacity": "500 kg",
                "Asset Id": "ROOM1-TBL-04"
            });

            this.state.startPlacement(model, 'floor');
        });
    }

    addTelephone() {
        this.loader.load(CONFIG.models.phone, (gltf) => {
            const model = gltf.scene;
            this.addHitbox(model);

            model.scale.set(100, 100, 100);
            model.userData.surfaceMounted = true;

            const box = new THREE.Box3().setFromObject(model);
            const objectBottom = box.min.y;
            const currentY = model.position.y;

            model.userData.yOffset = currentY - objectBottom;
            model.userData.baseY = 0;

            this.scene.add(model);
            this.state.addFloorObject(model);

            this.addObjectLabel(model, "Retro Telephone", {
                "Line": "Analog-01",
                "Intercepted": "True",
                "Voltage": "48V DC"
            });

            this.state.startPlacement(model, 'surface');
        });
    }


    addDevice() {
        this.loader.load(CONFIG.models.device, (gltf) => {
            const model = gltf.scene;
            this.addHitbox(model);

            model.scale.set(100, 100, 100);
            model.userData.surfaceMounted = true;

            const box = new THREE.Box3().setFromObject(model);
            const objectBottom = box.min.y;
            const currentY = model.position.y;

            model.userData.yOffset = currentY - objectBottom;
            model.userData.baseY = 0;

            this.scene.add(model);
            this.state.addFloorObject(model);

            this.addObjectLabel(model, "Retro Telephone", {
                "Line": "Analog-01",
                "Intercepted": "True",
                "Voltage": "48V DC"
            });

            this.state.startPlacement(model, 'surface');
        });
    }

    addObjectLabel(model, title, dummySpecs) {
        const div = document.createElement('div');
        div.className = 'mindmap-label';

        let specsHTML = '';
        for (const [key, val] of Object.entries(dummySpecs)) {
            specsHTML += `<br>• ${key}: ${val}`;
        }
        div.innerHTML = `<strong>${title}</strong>${specsHTML}`;

        const labelObject = new CSS2DObject(div);
        this.scene.add(labelObject);

        const lineGeometry = new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(),
            new THREE.Vector3()
        ]);
        const lineMaterial = new THREE.LineBasicMaterial({
            color: 0x4f46e5,
            linewidth: 2,
            transparent: true,
            opacity: 0.6
        });
        const pointerLine = new THREE.Line(lineGeometry, lineMaterial);
        this.scene.add(pointerLine);

        // INITIALIZE DEFAULT LOCAL ANCHOR POINT (Top center surface of the bounding box)
        model.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(model);
        const center = box.getCenter(new THREE.Vector3());
        const topCenterWorld = new THREE.Vector3(center.x, box.max.y, center.z);
        model.userData.localClickPoint = model.worldToLocal(topCenterWorld);

        const labelItem = {
            model: model,
            labelObject: labelObject,
            div: div,
            line: pointerLine,
            userPositioned: false
        };
        this.activeLabels.push(labelItem);
        this.makeLabelDraggable(labelItem);
    }

    getLabelAnchor(model) {
        const anchorPoint = new THREE.Vector3();
        if (model.userData.localClickPoint) {
            model.updateMatrixWorld(true);
            anchorPoint.copy(model.userData.localClickPoint);
            model.localToWorld(anchorPoint);
        } else {
            const box = new THREE.Box3().setFromObject(model);
            box.getCenter(anchorPoint);
            anchorPoint.y = box.max.y;
        }
        return anchorPoint;
    }

    // NEW METHOD — add anywhere in the class, e.g. right after addObjectLabel
    // Lets the user drag a label wherever they want; once dragged, the automatic
    // placement/collision logic leaves it alone.
    makeLabelDraggable(item) {
        item.div.style.pointerEvents = 'auto';
        item.div.style.cursor = 'grab';
        item.div.style.userSelect = 'none';

        let dragging = false;
        let lastX = 0;
        let lastY = 0;

        item.div.addEventListener('pointerdown', (e) => {
            dragging = true;
            item.userPositioned = true;
            lastX = e.clientX;
            lastY = e.clientY;
            item.div.style.cursor = 'grabbing';
            e.stopPropagation(); // don't let this fall through to OrbitControls/raycasting
            e.preventDefault();
        });

        window.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const dx = e.clientX - lastX;
            const dy = e.clientY - lastY;
            lastX = e.clientX;
            lastY = e.clientY;
            this.moveLabelByScreenDelta(item, dx, dy);
        });

        window.addEventListener('pointerup', () => {
            if (!dragging) return;
            dragging = false;
            item.div.style.cursor = 'grab';
        });
    }



    // Keeps a label fully on screen so it can never get clipped at a viewport edge.
    clampLabelToViewport(item) {
        if (!item.size) return;
        const margin = 12;
        const p = this.projectToScreen(item.labelObject.position);
        if (p.z > 1) return;

        const halfW = item.size.width / 2;
        const halfH = item.size.height / 2;

        const clampedX = THREE.MathUtils.clamp(p.x, margin + halfW, window.innerWidth - margin - halfW);
        const clampedY = THREE.MathUtils.clamp(p.y, margin + halfH, window.innerHeight - margin - halfH);

        this.moveLabelByScreenDelta(item, clampedX - p.x, clampedY - p.y);
    }

    // Camera-aligned "right"/"up" axes in world space, so a label can be nudged
    // by a pixel amount on screen regardless of how the orbit camera is angled.
    getCameraScreenAxes() {
        const matrix = this.camera.matrixWorld;
        const right = new THREE.Vector3().setFromMatrixColumn(matrix, 0).normalize();
        const up = new THREE.Vector3().setFromMatrixColumn(matrix, 1).normalize();
        return { right, up };
    }

    // World units covered by a single screen pixel at the depth of a world point.
    pixelToWorldUnits(worldPoint) {
        const distance = Math.max(this.camera.position.distanceTo(worldPoint), 0.001);
        const vFOV = THREE.MathUtils.degToRad(this.camera.fov);
        const visibleHeight = 2 * Math.tan(vFOV / 2) * distance;
        return visibleHeight / window.innerHeight;
    }

    // Projects a world point to pixel coordinates in the same space as getBoundingClientRect().
    projectToScreen(worldPoint) {
        const v = worldPoint.clone().project(this.camera);
        return {
            x: (v.x + 1) / 2 * window.innerWidth,
            y: (1 - v.y) / 2 * window.innerHeight,
            z: v.z
        };
    }

    // Moves a label's 3D position so that it shifts by an (dx, dy) pixel amount on screen.
    moveLabelByScreenDelta(item, dx, dy) {
        if (dx === 0 && dy === 0) return;
        const { right, up } = this.getCameraScreenAxes();
        const unit = this.pixelToWorldUnits(item.labelObject.position);
        item.labelObject.position.addScaledVector(right, dx * unit);
        item.labelObject.position.addScaledVector(up, -dy * unit);
    }

    // Screen-space bounding rect of a model's own silhouette (its projected footprint).
    getModelScreenRect(model) {
        const box = new THREE.Box3().setFromObject(model);
        const corners = [
            new THREE.Vector3(box.min.x, box.min.y, box.min.z),
            new THREE.Vector3(box.min.x, box.min.y, box.max.z),
            new THREE.Vector3(box.min.x, box.max.y, box.min.z),
            new THREE.Vector3(box.min.x, box.max.y, box.max.z),
            new THREE.Vector3(box.max.x, box.min.y, box.min.z),
            new THREE.Vector3(box.max.x, box.min.y, box.max.z),
            new THREE.Vector3(box.max.x, box.max.y, box.min.z),
            new THREE.Vector3(box.max.x, box.max.y, box.max.z)
        ];

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        let visible = false;

        corners.forEach((corner) => {
            const p = this.projectToScreen(corner);
            if (p.z > 1) return; // behind the camera, ignore
            visible = true;
            minX = Math.min(minX, p.x);
            maxX = Math.max(maxX, p.x);
            minY = Math.min(minY, p.y);
            maxY = Math.max(maxY, p.y);
        });

        if (!visible) return null;
        return { left: minX, right: maxX, top: minY, bottom: maxY };
    }

    // Screen-space rect of a label, derived from its own world position rather than
    // the DOM (which lags a frame behind), so collision checks stay accurate within
    // a single resolution pass. Element size is cached once it's known.
    getLabelScreenRect(item) {
        if (!item.size || item.size.width === 0) {
            const rect = item.div.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
                item.size = { width: rect.width, height: rect.height };
            }
        }
        if (!item.size) return null;

        const p = this.projectToScreen(item.labelObject.position);
        if (p.z > 1) return null;

        return {
            left: p.x - item.size.width / 2,
            right: p.x + item.size.width / 2,
            top: p.y - item.size.height / 2,
            bottom: p.y + item.size.height / 2
        };
    }

//     updateLabels() {
//         if (this.activeLabels.length === 0) return;

//         const modelPadding = 14; // gap kept between a label and the model it describes
//         const labelGap = 16;     // gap kept between two different labels
//         const iterations = 12;

//         // NEW — wrap the offset logic in a userPositioned check, and replace the
//         // per-item modelRect line with a shared list of every placed model's rect:
//         this.activeLabels.forEach(item => {
//             const anchorPoint = this.getLabelAnchor(item.model);
//             item.anchor = anchorPoint;

//             if (item.userPositioned) return; // user already chose where this goes

//             const box = new THREE.Box3().setFromObject(item.model);
//             const objectHeight = box.max.y - box.min.y;
//             const verticalClearance = Math.max(objectHeight * 2.0, 35.0);
//             const horizontalOffset = Math.max(objectHeight * 0.8, 15.0);

//             const anchorScreen = this.projectToScreen(anchorPoint);
//             const sideDirection = anchorScreen.x < window.innerWidth / 2 ? -1 : 1;
//             const { right } = this.getCameraScreenAxes();

//             item.labelObject.position.copy(anchorPoint);
//             item.labelObject.position.y = anchorPoint.y + verticalClearance;
//             item.labelObject.position.addScaledVector(right, sideDirection * horizontalOffset);
//         });

//         // Screen rects for every placed model, so a label avoids ALL of them —
//         // not just the one it describes.
//         const allModelRects = [...this.state.floorObjects, ...this.state.wallObjects]
//             .map(m => this.getModelScreenRect(m))
//             .filter(r => r !== null);

//         // Step 2: Iteratively resolve two kinds of overlap — a label sitting on
//         // top of the model it describes, and a label sitting on top of another
//         // label — converging over a handful of passes.
//         for (let pass = 0; pass < iterations; pass++) {
//             let adjusted = false;

//             // 2a. Push each label clear of its own model's screen silhouette.
//             this.activeLabels.forEach(item => {
//                 if (!item.modelRect) return;
//                 const rect = this.getLabelScreenRect(item);
//                 if (!rect) return;

//                 const overlapX = Math.min(rect.right, item.modelRect.right + modelPadding) -
//                     Math.max(rect.left, item.modelRect.left - modelPadding);
//                 const overlapY = Math.min(rect.bottom, item.modelRect.bottom + modelPadding) -
//                     Math.max(rect.top, item.modelRect.top - modelPadding);

//                 if (overlapX > 0 && overlapY > 0) {
//                     adjusted = true;
//                     const modelCenterX = (item.modelRect.left + item.modelRect.right) / 2;
//                     const modelCenterY = (item.modelRect.top + item.modelRect.bottom) / 2;
//                     const labelCenterX = (rect.left + rect.right) / 2;
//                     const labelCenterY = (rect.top + rect.bottom) / 2;

//                     // Push out along whichever axis needs the least movement to clear.
//                     if (overlapX < overlapY) {
//                         const dir = Math.sign(labelCenterX - modelCenterX) || 1;
//                         this.moveLabelByScreenDelta(item, dir * (overlapX + 4), 0);
//                     } else {
//                         const dir = Math.sign(labelCenterY - modelCenterY) || -1;
//                         this.moveLabelByScreenDelta(item, 0, dir * (overlapY + 4));
//                     }
//                 }
//             });

//             // 2b. Push any two overlapping labels apart from each other, symmetrically.
//             for (let i = 0; i < this.activeLabels.length; i++) {
//                 const itemA = this.activeLabels[i];

//                 for (let j = i + 1; j < this.activeLabels.length; j++) {
//                     const itemB = this.activeLabels[j];

//                     const rectA = this.getLabelScreenRect(itemA);
//                     const rectB = this.getLabelScreenRect(itemB);
//                     if (!rectA || !rectB) continue;

//                     const overlapX = Math.min(rectA.right + labelGap, rectB.right + labelGap) -
//                         Math.max(rectA.left - labelGap, rectB.left - labelGap);
//                     const overlapY = Math.min(rectA.bottom + labelGap, rectB.bottom + labelGap) -
//                         Math.max(rectA.top - labelGap, rectB.top - labelGap);

//                     if (overlapX > 0 && overlapY > 0) {
//                         adjusted = true;
//                         const centerAx = (rectA.left + rectA.right) / 2;
//                         const centerAy = (rectA.top + rectA.bottom) / 2;
//                         const centerBx = (rectB.left + rectB.right) / 2;
//                         const centerBy = (rectB.top + rectB.bottom) / 2;

//                         if (overlapX < overlapY) {
//                             const dir = Math.sign(centerBx - centerAx) || 1;
//                             const push = overlapX / 2 + 2;
//                             this.moveLabelByScreenDelta(itemA, -dir * push, 0);
//                             this.moveLabelByScreenDelta(itemB, dir * push, 0);
//                         } else {
//                             const dir = Math.sign(centerBy - centerAy) || 1;
//                             const push = overlapY / 2 + 2;
//                             this.moveLabelByScreenDelta(itemA, 0, -dir * push);
//                             this.moveLabelByScreenDelta(itemB, 0, dir * push);
//                         }
//                     }
//                 }
//             }

//             if (!adjusted) break;
//         }

//         // Step 3: Draw the connector lines from the exact clicked point on the
//         // model up to its now collision-free label position.
//        // REPLACE the whole 2a block with:
// this.activeLabels.forEach(item => {
//     if (item.userPositioned) return; // left exactly where the user put it
//     let rect = this.getLabelScreenRect(item);
//     if (!rect) return;

//     allModelRects.forEach(modelRect => {
//         const overlapX = Math.min(rect.right, modelRect.right + modelPadding) -
//             Math.max(rect.left, modelRect.left - modelPadding);
//         const overlapY = Math.min(rect.bottom, modelRect.bottom + modelPadding) -
//             Math.max(rect.top, modelRect.top - modelPadding);

//         if (overlapX > 0 && overlapY > 0) {
//             adjusted = true;
//             const modelCenterX = (modelRect.left + modelRect.right) / 2;
//             const modelCenterY = (modelRect.top + modelRect.bottom) / 2;
//             const labelCenterX = (rect.left + rect.right) / 2;
//             const labelCenterY = (rect.top + rect.bottom) / 2;

//             if (overlapX < overlapY) {
//                 const dir = Math.sign(labelCenterX - modelCenterX) || 1;
//                 this.moveLabelByScreenDelta(item, dir * (overlapX + 4), 0);
//             } else {
//                 const dir = Math.sign(labelCenterY - modelCenterY) || -1;
//                 this.moveLabelByScreenDelta(item, 0, dir * (overlapY + 4));
//             }

//             const updated = this.getLabelScreenRect(item);
//             if (updated) rect = updated; // re-check later models against the new spot
//         }
//     });
// });
//     }


updateLabels() {
    if (this.activeLabels.length === 0) return;

    const modelPadding = 14; // gap kept between a label and any model
    const labelGap = 16;     // gap kept between two different labels
    const iterations = 12;

    // Step 1: Place each label outward/upward from its clicked anchor point,
    // biased away from the screen's horizontal center. Labels the user has
    // already dragged into place (userPositioned) are left exactly where they are.
    this.activeLabels.forEach(item => {
        const anchorPoint = this.getLabelAnchor(item.model);
        item.anchor = anchorPoint;

        if (item.userPositioned) return;

        const box = new THREE.Box3().setFromObject(item.model);
        const objectHeight = box.max.y - box.min.y;

        const verticalClearance = Math.max(objectHeight * 2.0, 35.0);
        const horizontalOffset = Math.max(objectHeight * 0.8, 15.0);

        const anchorScreen = this.projectToScreen(anchorPoint);
        const sideDirection = anchorScreen.x < window.innerWidth / 2 ? -1 : 1;
        const { right } = this.getCameraScreenAxes();

        item.labelObject.position.copy(anchorPoint);
        item.labelObject.position.y = anchorPoint.y + verticalClearance;
        item.labelObject.position.addScaledVector(right, sideDirection * horizontalOffset);
    });

    // Screen rects for every placed model, so a label avoids ALL of them —
    // not just the one it happens to describe.
    const allModelRects = [...this.state.floorObjects, ...this.state.wallObjects]
        .map(m => this.getModelScreenRect(m))
        .filter(r => r !== null);

    // Step 2: Iteratively resolve overlap — a label sitting on top of any
    // model, and a label sitting on top of another label — converging over
    // a handful of passes.
    for (let pass = 0; pass < iterations; pass++) {
        let adjusted = false;

        // 2a. Push each (non-dragged) label clear of every model's silhouette.
        this.activeLabels.forEach(item => {
            if (item.userPositioned) return;
            let rect = this.getLabelScreenRect(item);
            if (!rect) return;

            allModelRects.forEach(modelRect => {
                const overlapX = Math.min(rect.right, modelRect.right + modelPadding) -
                    Math.max(rect.left, modelRect.left - modelPadding);
                const overlapY = Math.min(rect.bottom, modelRect.bottom + modelPadding) -
                    Math.max(rect.top, modelRect.top - modelPadding);

                if (overlapX > 0 && overlapY > 0) {
                    adjusted = true;
                    const modelCenterX = (modelRect.left + modelRect.right) / 2;
                    const modelCenterY = (modelRect.top + modelRect.bottom) / 2;
                    const labelCenterX = (rect.left + rect.right) / 2;
                    const labelCenterY = (rect.top + rect.bottom) / 2;

                    if (overlapX < overlapY) {
                        const dir = Math.sign(labelCenterX - modelCenterX) || 1;
                        this.moveLabelByScreenDelta(item, dir * (overlapX + 4), 0);
                    } else {
                        const dir = Math.sign(labelCenterY - modelCenterY) || -1;
                        this.moveLabelByScreenDelta(item, 0, dir * (overlapY + 4));
                    }

                    // Re-read the rect so later models in this same pass check
                    // against the label's already-updated position.
                    const updated = this.getLabelScreenRect(item);
                    if (updated) rect = updated;
                }
            });
        });

        // 2b. Push any two overlapping labels apart from each other. A label
        // the user dragged into place is treated as fixed: the other one
        // gets the full push instead of splitting it 50/50.
        for (let i = 0; i < this.activeLabels.length; i++) {
            const itemA = this.activeLabels[i];

            for (let j = i + 1; j < this.activeLabels.length; j++) {
                const itemB = this.activeLabels[j];
                if (itemA.userPositioned && itemB.userPositioned) continue;

                const rectA = this.getLabelScreenRect(itemA);
                const rectB = this.getLabelScreenRect(itemB);
                if (!rectA || !rectB) continue;

                const overlapX = Math.min(rectA.right + labelGap, rectB.right + labelGap) -
                    Math.max(rectA.left - labelGap, rectB.left - labelGap);
                const overlapY = Math.min(rectA.bottom + labelGap, rectB.bottom + labelGap) -
                    Math.max(rectA.top - labelGap, rectB.top - labelGap);

                if (overlapX > 0 && overlapY > 0) {
                    adjusted = true;
                    const centerAx = (rectA.left + rectA.right) / 2;
                    const centerAy = (rectA.top + rectA.bottom) / 2;
                    const centerBx = (rectB.left + rectB.right) / 2;
                    const centerBy = (rectB.top + rectB.bottom) / 2;

                    if (overlapX < overlapY) {
                        const dir = Math.sign(centerBx - centerAx) || 1;
                        if (itemA.userPositioned) {
                            this.moveLabelByScreenDelta(itemB, dir * (overlapX + 4), 0);
                        } else if (itemB.userPositioned) {
                            this.moveLabelByScreenDelta(itemA, -dir * (overlapX + 4), 0);
                        } else {
                            const push = overlapX / 2 + 2;
                            this.moveLabelByScreenDelta(itemA, -dir * push, 0);
                            this.moveLabelByScreenDelta(itemB, dir * push, 0);
                        }
                    } else {
                        const dir = Math.sign(centerBy - centerAy) || 1;
                        if (itemA.userPositioned) {
                            this.moveLabelByScreenDelta(itemB, 0, dir * (overlapY + 4));
                        } else if (itemB.userPositioned) {
                            this.moveLabelByScreenDelta(itemA, 0, -dir * (overlapY + 4));
                        } else {
                            const push = overlapY / 2 + 2;
                            this.moveLabelByScreenDelta(itemA, 0, -dir * push);
                            this.moveLabelByScreenDelta(itemB, 0, dir * push);
                        }
                    }
                }
            }
        }

        if (!adjusted) break;
    }

    // Step 2c: never let a label get clipped at the edge of the viewport
    // (this is what was cropping the topmost label).
    this.activeLabels.forEach(item => this.clampLabelToViewport(item));

    // Step 3: Draw the connector lines from the exact clicked point on the
    // model up to its now collision-free (or user-chosen) label position.
    this.activeLabels.forEach(item => {
        const anchorPoint = item.anchor || this.getLabelAnchor(item.model);
        const positions = item.line.geometry.attributes.position.array;

        positions[0] = anchorPoint.x;
        positions[1] = anchorPoint.y;
        positions[2] = anchorPoint.z;

        positions[3] = item.labelObject.position.x;
        positions[4] = item.labelObject.position.y;
        positions[5] = item.labelObject.position.z;

        item.line.geometry.attributes.position.needsUpdate = true;
    });
}

    animate() {
        requestAnimationFrame(() => this.animate());

        this.animationManager.update();
        this.controls.update();

        // Update label coordinates/anti-collisions BEFORE rendering the scene frame
        this.updateLabels();

        this.renderer.render(this.scene, this.camera);
        this.labelRenderer.render(this.scene, this.camera);
    }

    start() {
        this.loadRoom()
            .then(() => {
                this.animate();
            })
            .catch(console.error);
    }

    addHitbox(model) {
        const tempScale = model.scale.clone();
        model.scale.set(1, 1, 1);
        model.updateMatrixWorld(true);

        const box = new THREE.Box3().setFromObject(model);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());

        const geometry = new THREE.BoxGeometry(size.x, size.y, size.z);
        const material = new THREE.MeshBasicMaterial({
            transparent: true,
            opacity: 0,
            depthWrite: false
        });

        const hitbox = new THREE.Mesh(geometry, material);

        model.worldToLocal(center);
        hitbox.position.copy(center);
        model.add(hitbox);

        model.scale.copy(tempScale);
        model.updateMatrixWorld(true);
    }
}

// ============================================================
// INITIALIZATION
// ============================================================

const sceneManager = new SceneManager();
sceneManager.start();

document.getElementById('addClockBtn')?.addEventListener('click', () => {
    sceneManager.addCCTV();
});

document.getElementById('addChairBtn')?.addEventListener('click', () => {
    sceneManager.addChair();
});

document.getElementById('addTelephoneBtn')?.addEventListener('click', () => {
    sceneManager.addTelephone();
});

document.getElementById('addTableBtn')?.addEventListener('click', () => {
    sceneManager.addTable();
});

document.getElementById('addCupboardBtn')?.addEventListener('click', () => {
    sceneManager.addCupboard();
});

document.getElementById('addDeviceBtn')?.addEventListener('click', () => {
    sceneManager.addDevice();
});