-- Reads or clicks the tray menu of an app through the Accessibility API.
--
-- Usage: osascript macos.applescript menu PID
--        osascript macos.applescript click PID LABEL
--
-- "menu" prints "true<TAB>label" for each enabled item and "false<TAB>label" for
-- each disabled one. It doesn't print anything if the app doesn't have a tray icon.

on run argv
	set theCommand to item 1 of argv
	set appPid to (item 2 of argv) as integer
	set theIcon to findIcon(appPid)
	if theIcon is missing value then
		if theCommand is "menu" then return
		error "the app doesn't have a tray icon"
	end if
	try
		openMenu(theIcon)
		if theCommand is "menu" then
			set theLines to readMenu(theIcon)
			closeMenu(theIcon)
			return theLines
		else if theCommand is "click" then
			clickItem(theIcon, item 3 of argv)
			return
		end if
		error "unknown command " & theCommand
	on error theMessage number theNumber
		closeMenu(theIcon)
		error theMessage number theNumber
	end try
end run

-- The tray icon is in a menu bar of its own. The process can have another menu bar
-- for the application menu, and that one starts with the Apple menu.
on findIcon(appPid)
	tell application "System Events"
		set theProcess to first process whose unix id is appPid
		repeat with theBar in menu bars of theProcess
			set theItems to menu bar items of theBar
			if (count of theItems) > 0 then
				set firstItem to item 1 of theItems
				if name of firstItem is not "Apple" then return firstItem
			end if
		end repeat
	end tell
	return missing value
end findIcon

on openMenu(theIcon)
	tell application "System Events"
		click theIcon
		repeat 20 times
			if exists menu 1 of theIcon then return
			delay 0.5
		end repeat
	end tell
	error "the tray menu did not open"
end openMenu

on readMenu(theIcon)
	tell application "System Events"
		set theNames to name of every menu item of menu 1 of theIcon
		set theStates to enabled of every menu item of menu 1 of theIcon
	end tell
	set output to ""
	repeat with i from 1 to count of theNames
		-- Separators don't have a name.
		if item i of theNames is not missing value then
			set output to output & (item i of theStates) & tab & (item i of theNames) & linefeed
		end if
	end repeat
	return output
end readMenu

on clickItem(theIcon, theLabel)
	tell application "System Events"
		click menu item theLabel of menu 1 of theIcon
	end tell
end clickItem

on closeMenu(theIcon)
	tell application "System Events"
		try
			perform action "AXCancel" of menu 1 of theIcon
		on error
			key code 53 -- Escape
		end try
	end tell
	-- Accessibility may still list the menu just after it closes. Then openMenu() in
	-- the next run would take it for an open menu.
	delay 1
end closeMenu
