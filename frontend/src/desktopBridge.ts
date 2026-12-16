export const desktopBridge = (window as Window & {
  webkit?: { messageHandlers?: { meetingRoomDesktop?: { postMessage: (body: object) => Promise<unknown> } } }
}).webkit?.messageHandlers?.meetingRoomDesktop

// Windows uses Chromium's microphone and WASAPI loopback capture.
const windowsBridge = (window as Window & {
  meetingRoomWindows?: { postMessage: (body: object) => Promise<unknown> }
}).meetingRoomWindows
export const isWindowsDesktop = !!windowsBridge
export const storageBridge = desktopBridge ?? windowsBridge
export const systemAudio = !!desktopBridge || isWindowsDesktop
