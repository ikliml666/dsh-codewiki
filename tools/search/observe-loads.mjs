import fs from 'node:fs'
export async function load(url, context, nextLoad) {
  fs.appendFileSync(process.env.CW_LOAD_LOG, url + '\n')
  return nextLoad(url, context)
}