// See README.md in this directory - a custom MV3-compatible OpenCV.js build,
// not the @techstark/opencv-js package. Untyped by design, same as that
// package's own surface (tableLayout.ts's OpenCvModule = any already covers
// this) - the default export is a thenable (not a real Promise) that
// resolves to the cv module. Never `await` it directly - see README.md.
declare const cvReadyThenable: PromiseLike<unknown>;
export default cvReadyThenable;
