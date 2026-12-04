// The shell's single entry to the live room.
import { mountRoom, type RoomViewOptions } from './live/room-view.ts'

export type { RoomViewOptions }

export function openRoom(container: HTMLElement, options: RoomViewOptions): { destroy(): void } {
  return mountRoom(container, options)
}
