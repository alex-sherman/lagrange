import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "io.asherman.lagrange",
  appName: "Lagrange",
  webDir: "dist",
  server: {
    // Allow HTTP/WS connections to the desktop Lagrange daemon over local LAN.
    androidScheme: "http",
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
    backgroundColor: "#111212",
  },
  ios: {
    backgroundColor: "#111212",
    contentInset: "never",
  },
};

export default config;
