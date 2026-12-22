import { connect } from '../lib/store.mjs'
export const demo = process.env.DEMO==='1' || (import.meta.dev && !process.env.OPENAI_API_KEY)
export const store = connect(demo)
