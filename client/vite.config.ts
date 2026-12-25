import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = "http://127.0.0.1:8120";
export default defineConfig({ plugins: [react()], server: { port: 8121, proxy: { "/v1": api } } });
