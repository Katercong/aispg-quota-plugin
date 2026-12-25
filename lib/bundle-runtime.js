/** Local, no-build browser bundle for DSH's standard client-module loader. */
export default function wrapClient(id, body) {
  return `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory:require=>{var module={exports:{}};var exports=module.exports;const react=require('react'),h=react.createElement;${body};return module.exports;}});`
}
