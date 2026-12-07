import type { LagrangeBridge } from "../electron/preload";

declare global {
  interface Window {
    lagrange: LagrangeBridge;
  }
}

export {};
