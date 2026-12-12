import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Eaglewatch",
    short_name: "Eaglewatch",
    description: "Eaglewatch Security Operations Management",
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    // Slate-900 (#0f172a) — matches the app's dark primary brand colour.
    // background_color is white so the splash screen looks clean before the
    // shell renders.
    theme_color: "#0f172a",
    background_color: "#ffffff",
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512-maskable.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
    shortcuts: [
      { name: "New Sound-off", short_name: "Sound-off", url: "/dashboard/reports/guard/soundoff/new" },
      { name: "New UIR", short_name: "UIR", url: "/dashboard/reports/guard/uir/new" },
      { name: "Confirm Arrival", short_name: "Arrival", url: "/dashboard/reports/guard/arrival" },
    ],
  };
}
