// Keep the live runner and the offline verifier on exactly the same list.
export const suites=[
  ['lifecycle-web'], ['coordination-web'], ['joint-web'], ['participation-web'], ['dialogue-web'], ['recovery-web'],
  ['requests-integration'], ['requests-extra','requests-integration','requests-integration.json','--extra-evidence'],
  ['status-web'], ['session-modes-web'], ['workflow-integration',undefined,'workflow-host-result.json'], ['continuation-web'],
  ['materials-web'], ['redo-ui'], ['redo-ui-files'], ['notices-web'], ['sources-integration'],
  ['sources-timed','native-sources','sources-web.json','--web','--timed'],
  ['automation-web'], ['schedule-web'], ['workflow-web',undefined,'workflow-editor-result.json'],
  ['directories-web'], ['memory-access-web'], ['schedule-models-web'], ['model-switch-web'],
  ['ptc-wait-web'], ['ptc-contract-web'], ['presented-links-web'], ['saved-plan-web'], ['retry-stop-web'],
  ['directory-ui-web'], ['dormant-web'],
]
