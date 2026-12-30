import type { ModelRoute } from '../src/shared/models.js'

// A small, registered synthetic route for tests whose focus is authorization,
// receipt processing or graph execution, without any model network access.
export function modelContext(route:ModelRoute={provider:'fixture',model:'default'}) {
  const agent={status:'idle',model:{current:()=>({...route})}}
  return {
    agents:{get:()=>agent},
    llm:{
      listProviders:()=>[{id:route.provider,name:route.provider}],
      listModels:async(provider:string)=>provider===route.provider?[{id:route.model,name:route.model,provider}]:[],
      isModelInCatalog:async(p:string,m:string)=>p===route.provider && m===route.model,
      resolveCallConfig:async(input:ModelRoute)=>({...input}),
    },
  }
}
