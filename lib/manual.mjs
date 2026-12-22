import {connect} from './store.mjs'
import {publish} from './daily.mjs'
if (!process.env.OPENAI_API_KEY) throw Error('OPENAI_API_KEY が必要です')
const force = process.argv.slice(2).includes('--force')
const store=connect()
try { console.log(await publish(store, {force})?'公開しました':'本日分は公開済みです') }
catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
finally { store.close() }
