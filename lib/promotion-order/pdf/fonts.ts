import { Font } from '@react-pdf/renderer'
import path from 'path'

// The built-in Helvetica has no Philippine Peso glyph. Arimo (Apache-2.0, same metrics) has it; read from public/ at runtime.
const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})
