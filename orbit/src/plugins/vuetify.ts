import '@mdi/font/css/materialdesignicons.css'
import 'vuetify/styles'
import { createVuetify } from 'vuetify'

/**
 * Vuetify setup. Components and directives are imported on demand by
 * vite-plugin-vuetify (`autoImport`), so only what the templates use is bundled.
 *
 * Defaults keep form controls compact: these tools are dense control panels next to
 * a canvas, not forms.
 */
export default createVuetify({
  theme: { defaultTheme: 'dark' },
  defaults: {
    VTextField: { density: 'compact', variant: 'outlined', hideDetails: 'auto' },
    VSelect: { density: 'compact', variant: 'outlined', hideDetails: true },
    VFileInput: { density: 'compact', variant: 'outlined', hideDetails: 'auto' },
    VSwitch: { density: 'compact', hideDetails: true, color: 'primary', inset: true },
    VCheckbox: { density: 'compact', hideDetails: true },
    VSlider: { density: 'compact', hideDetails: true, color: 'primary' },
    VCard: { variant: 'flat' },
  },
})
