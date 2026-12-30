// A quit confirmation for a disposable Desktop Profile must be answered
// through the app's native window. No global keys, clicks or permission changes.
import AppKit
import ApplicationServices

func require(_ allowed:Bool) { if !allowed { exit(3) } }
let args=CommandLine.arguments
guard args.count==3, let pid=pid_t(args[1]), pid>1,
      let app=NSRunningApplication(processIdentifier:pid),
      app.bundleIdentifier=="com.deepseek.dsh",
      app.executableURL?.path=="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"
else { exit(2) }
let proc=Process(), output=Pipe()
proc.executableURL=URL(fileURLWithPath:"/bin/ps")
proc.arguments=["-p",String(pid),"-o","command="]
proc.standardOutput=output
try proc.run()
let command=String(decoding:output.fileHandleForReading.readDataToEndOfFile(),as:UTF8.self)
require(command.contains(" --user-data-dir=/private/tmp/kun-r3.") && command.contains("/window-data --remote-debugging-port=0 "))
require(AXIsProcessTrusted())
let root=AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(root,0.75)
func value(_ e:AXUIElement,_ attr:String)->CFTypeRef? {
    var v:CFTypeRef?
    if AXUIElementCopyAttributeValue(e,attr as CFString,&v) != .success {return nil}
    return v
}
let windows=value(root,kAXWindowsAttribute) as? [AXUIElement] ?? []
func children(_ item:AXUIElement,_ depth:Int)->[AXUIElement] {
    if depth<=0 {return []}
    let found=value(item,kAXChildrenAttribute) as? [AXUIElement] ?? []
    return [item]+found.prefix(16).flatMap{children($0,depth-1)}
}
for w in windows {
    let tree=children(w,4)
    let buttons=tree.filter{value($0,kAXRoleAttribute) as? String=="AXButton"}
    let titles=buttons.compactMap{value($0,kAXTitleAttribute) as? String}.filter{!$0.isEmpty}
    let labels=tree.filter{value($0,kAXRoleAttribute) as? String=="AXStaticText"}
        .compactMap{value($0,kAXValueAttribute) as? String}
    if args[2]=="status" { print(titles,labels.map{String($0.prefix(90))}) }
    guard labels.contains("Quit DeepSeek Harness?"), titles.contains("Cancel"),
          let quit=buttons.first(where:{value($0,kAXTitleAttribute) as? String=="Quit"}) else {continue}
    if args[2]=="confirm" {
        require(AXUIElementPerformAction(quit,kAXPressAction as CFString)==AXError.success)
        print("confirmed")
        exit(0)
    }
}
if args[2]=="confirm" {exit(1)}
