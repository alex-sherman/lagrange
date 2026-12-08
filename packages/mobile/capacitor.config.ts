import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.lagrange.mobile",
  appName: "Lagrange",
  webDir: "dist",
  server: {
    // Allow HTTP/WS connections to the desktop Lagrange daemon over local LAN.
    androidScheme: "http",
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
    backgroundColor: "#1b1d1e",
  },
};

export default config;
