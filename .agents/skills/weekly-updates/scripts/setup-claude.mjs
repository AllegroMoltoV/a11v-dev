import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const dir = '.claude/skills/weekly-updates'
const file = dir + '/SKILL.md'
const canonical = '.agents/skills/weekly-updates/SKILL.md'
const header = readFileSync(canonical,'utf8').replaceAll('\r\n','\n').split(/^---\s*$/m)[1].trim()
const content = '---\n'+header+'\n---\n\nRead '+canonical+' from the repository root and follow its instructions. Resolve references and scripts relative to that canonical file.\n'
execFileSync('git',['check-ignore','-q',file])
if (existsSync(file)) {
  if (readFileSync(file,'utf8').replaceAll('\r\n','\n') !== content) throw Error('Review existing local skill before changing it')
} else {
  mkdirSync(dir,{recursive:true})
  writeFileSync(file,content,{flag:'wx'})
}
console.log(file)
