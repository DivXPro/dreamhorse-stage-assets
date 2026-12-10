# DreamHorse Pose

DreamHorse Pose is the first static pose plugin for the DreamHorse 3D stage. In DreamLoom, open 插件 → 动作与姿势, choose a drama and install any category.

Version 1.0.0 includes 12 procedurally authored poses from Camera Studio, in three categories: standing and gait, ground and seated, and full-body gestures.

Each `.pose.glb` contains a static joint hierarchy with local transforms. `extras.poseChannels` identifies the rotation and translation channels applied by the DreamLoom installer. Preview translations describe a reference skeleton. The GLBs contain no mesh, skin, texture, or animation. Install via the plugin menu to retain the pose's rig and coordinate metadata.

The application reads `catalog.json` from `main` and downloads category files from the corresponding GitHub Release. Release categories are independently downloadable.

The poses were converted from `seedPoses` in `@dreamerbird/camera-studio@1.9.2`. See `LICENSE` and `NOTICE` for attribution. The third-party DPL and QBX collections are outside this release.
