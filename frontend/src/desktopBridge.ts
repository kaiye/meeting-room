export const desktopBridge = (window as Window & {
  webkit?: { messageHandlers?: { meetingRoomDesktop?: { postMessage: (body: object) => Promise<unknown> } } }
}).webkit?.messageHandlers?.meetingRoomDesktop
