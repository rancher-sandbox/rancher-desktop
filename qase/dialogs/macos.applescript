-- Reads or closes the error box of an app through the Accessibility API.
--
-- Usage: osascript macos.applescript read PID
--        osascript macos.applescript press PID
--
-- "read" prints the texts in the box, and "press" presses its OK button. Both fail
-- if the app doesn't show an error box.

on run argv
	set theCommand to item 1 of argv
	set appPid to (item 2 of argv) as integer
	set theBox to findBox(appPid)
	if theCommand is "read" then
		tell application "System Events" to set theTexts to value of every static text of theBox
		set AppleScript's text item delimiters to linefeed
		return theTexts as text
	else if theCommand is "press" then
		tell application "System Events" to click button "OK" of theBox
		return
	end if
	error "unknown command " & theCommand
end run

on findBox(appPid)
	tell application "System Events"
		set theProcess to first process whose unix id is appPid
		repeat with theWindow in windows of theProcess
			if exists button "OK" of theWindow then return contents of theWindow
		end repeat
	end tell
	error "the app doesn't show an error box"
end findBox
