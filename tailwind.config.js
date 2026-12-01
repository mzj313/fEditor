/** @type {import('tailwindcss').Config} */
export default {
  // 只扫描独立播放器窗口，避免把主界面的类名带进产物
  content: ["./src/pages/audio-player.html", "./src/player/**/*.{ts,tsx}"],
  theme: {
    extend: {},
  },
  plugins: [],
};
