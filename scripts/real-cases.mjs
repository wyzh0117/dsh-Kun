// Scenario metadata for synthetic route and coverage checks.
export function realCases(pair) {
  const cases=[]
  function run(key,script,args,file,mode,group) {
    cases.push({key,script,args,file:file+'.json',mode,...(group && {group})})
  }
  for(const name of ['flash','muse']) run('probe-'+name,'probe',[name],'cloud-probe-'+name,'probe')
  for(const name of ['assigned','control']) run('parallel-'+name,'parallel',[name,pair],'cloud-parallel-'+name,'autonomous')
  for(const name of ['order','pool']) run('schedule-'+name,'schedules',[name],'cloud-schedules-'+name,'preset')
  for(const name of ['new','existing','named','efforts','conflict','unavailable','plan'])
    run('direct-'+name,'direct',[name],'cloud-direct-'+name,'natural-language')
  for(const name of ['reuse','pending','resume','copy']) run(name,'reuse',[name],'cloud-'+name,'preset')
  for(const name of ['preset','autonomous','reusable','mixed','binding'])
    run('business-'+name,'business',[name],'business-'+name,name==='preset'?'preset':'autonomous')
  run('rework','rework',[],'cloud-rework','preset')
  run('weekly','weekly',[],'business-weekly','autonomous')
  for(const [scenario,suffix] of [['before',''],['natural','-live'],['explicit','-live'],['notice','-closed'],
      ['authorized','-closed'],['files','-files'],['compact',''],['restart',''],['style','-live']]) {
    for(const group of ['isolated','open']) {
      const name=scenario+'-'+group
      run(name,'handoff'+suffix,scenario==='files'?[group]:[scenario,group],name,'preset',group)
    }
  }
  return cases
}
