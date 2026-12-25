import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// Vercel serves api/checklist.js itself. This does the same for `npm run dev`.
function localApi() {
  return {
    name: 'local-api',
    apply: 'serve',
    configureServer(server) {
      Object.assign(process.env, loadEnv(server.config.mode, server.config.envDir, ['VITE_', 'GEMINI_']))
      server.middlewares.use('/api/checklist', async (req, res, next) => {
        try {
          const { default: handler } = await server.ssrLoadModule('/api/checklist.js')
          await handler(req, res)
        } catch (error) {
          next(error)
        }
      })
    }
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), localApi()],
})
