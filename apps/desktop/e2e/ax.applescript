-- Accessibility helpers for macos-quit.sh: they drive and read the running app through
-- System Events, as assistive software does. The WebView exposes its DOM in the same tree.
--
-- Usage: osascript ax.applescript <command> [pid] [args...]
--   trusted                          whether this shell may use accessibility
--   front <pid>                      bring the app forward; prints whether it is frontmost
--   windows <pid>                    number of windows
--   minimized <pid> / minimize <pid> read or set the first window's minimized state
--   close-button <pid>               click the first window's red close button
--   keys <pid> <spec>                cmd-q, cmd-q-twice, cmd-w, left, right or type:<text>, sent only
--                                    after bringing the app forward ("not-frontmost" if it fails)
--   keys-as-is <pid> <spec>          the same without bringing the app forward: sent only if
--                                    it is frontmost already; reports AXMinimized just before
--   keys-timed <pid> <spec>          like keys-as-is, but prints the epoch time (seconds) taken
--                                    just before the keystroke, then the result
--   count <pid> <role> <needle>      elements of the first window with this role ("*": any)
--   press <pid> <role> <needle>      AXPress the first match
--   focus <pid> <role> <needle>      focus the first match (clicks it if focusing fails)
--   value <pid> <role> <needle>      the first match's value
--   label <pid> <role> <needle>      the first match's title, description or value that
--                                    contains the needle (without "="), or <missing>
--   quit-item <pid>                  the app menu's Quit item and its key equivalent
--   dump <pid>                       the first window's tree, one element per line
-- A needle matches an element's title, description or value: "=text" exactly, otherwise
-- as a substring; an empty needle matches every element.

on run argv
	set cmd to item 1 of argv
	if cmd is "trusted" then
		tell application "System Events" to return (UI elements enabled) as text
	end if
	set pid to (item 2 of argv) as integer
	tell application "System Events" to set p to first process whose unix id is pid
	if cmd is "front" then return my bringFront(p)
	if cmd is "windows" then
		tell application "System Events" to return (count of windows of p) as text
	end if
	if cmd is "minimized" then
		tell application "System Events" to return (value of attribute "AXMinimized" of window 1 of p) as text
	end if
	if cmd is "minimize" then
		tell application "System Events" to set value of attribute "AXMinimized" of window 1 of p to true
		return "ok"
	end if
	if cmd is "close-button" then
		tell application "System Events" to click (first button of window 1 of p whose subrole is "AXCloseButton")
		return "clicked"
	end if
	if cmd is "keys" then
		if my bringFront(p) is not "true" then return "not-frontmost"
		return my sendKeys(item 3 of argv)
	end if
	if cmd is "keys-as-is" then
		tell application "System Events"
			if not (frontmost of p) then return "not-frontmost"
			set m to (value of attribute "AXMinimized" of window 1 of p) as text
		end tell
		return my sendKeys(item 3 of argv) & " (AXMinimized just before: " & m & ")"
	end if
	if cmd is "keys-timed" then
		tell application "System Events"
			if not (frontmost of p) then return "not-frontmost"
		end tell
		set t to do shell script "perl -MTime::HiRes=time -e 'printf \"%.3f\", time'"
		return t & " " & my sendKeys(item 3 of argv)
	end if
	if cmd is "count" then return (count of my findAll(p, item 3 of argv, item 4 of argv)) as text
	if cmd is "press" then
		set found to my findAll(p, item 3 of argv, item 4 of argv)
		if (count of found) is 0 then return "missing"
		tell application "System Events" to perform action "AXPress" of (item 1 of found)
		return "pressed"
	end if
	if cmd is "focus" then
		set found to my findAll(p, item 3 of argv, item 4 of argv)
		if (count of found) is 0 then return "missing"
		return my focusElement(p, item 1 of found)
	end if
	if cmd is "value" then
		set found to my findAll(p, item 3 of argv, item 4 of argv)
		if (count of found) is 0 then return "<missing>"
		tell application "System Events" to set v to value of (item 1 of found)
		return my textOf(v)
	end if
	if cmd is "label" then
		set needle to item 4 of argv
		set found to my findAll(p, item 3 of argv, needle)
		if (count of found) is 0 then return "<missing>"
		if needle starts with "=" then set needle to text 2 thru -1 of needle
		repeat with l in my labelsOf(item 1 of found)
			if (l as text) contains needle then return l as text
		end repeat
		return "<missing>"
	end if
	if cmd is "quit-item" then return my quitItem(p)
	if cmd is "dump" then return my dumpTree(p)
	error "unknown command: " & cmd
end run

on bringFront(p)
	tell application "System Events"
		set frontmost of p to true
		repeat 30 times
			if frontmost of p then exit repeat
			delay 0.1
		end repeat
		return (frontmost of p) as text
	end tell
end bringFront

on sendKeys(spec)
	tell application "System Events"
		if spec is "cmd-q" then
			keystroke "q" using command down
		else if spec is "cmd-q-twice" then
			keystroke "q" using command down
			delay 0.1
			keystroke "q" using command down
		else if spec is "cmd-w" then
			keystroke "w" using command down
		else if spec is "left" then
			key code 123
		else if spec is "right" then
			key code 124
		else if spec starts with "type:" then
			keystroke (text 6 thru -1 of spec)
		else
			error "unknown keys: " & spec
		end if
	end tell
	return "sent"
end sendKeys

on focusElement(p, e)
	tell application "System Events"
		try
			set value of attribute "AXFocused" of e to true
		end try
		delay 0.3
		if my isFocused(e) then return "true"
		set {x, y} to position of e
		set {w, h} to size of e
		tell p to click at {x + w / 2, y + h / 2}
		delay 0.3
		return (my isFocused(e)) as text
	end tell
end focusElement

on isFocused(e)
	tell application "System Events"
		try
			return (value of attribute "AXFocused" of e) is true
		end try
	end tell
	return false
end isFocused

on findAll(p, wantRole, needle)
	set matches to {}
	tell application "System Events"
		if (count of windows of p) is 0 then return matches
		set els to entire contents of window 1 of p
	end tell
	repeat with itemRef in els
		set e to contents of itemRef
		set r to ""
		try
			tell application "System Events" to set r to role of e
		end try
		if wantRole is "*" or r is wantRole then
			if my matchesNeedle(my labelsOf(e), needle) then set end of matches to e
		end if
	end repeat
	return matches
end findAll

on matchesNeedle(labels, needle)
	if needle is "" then return true
	repeat with l in labels
		if needle starts with "=" then
			if (l as text) is (text 2 thru -1 of needle) then return true
		else if (l as text) contains needle then
			return true
		end if
	end repeat
	return false
end matchesNeedle

-- Title, description and value; whichever the element has.
on labelsOf(e)
	set out to {}
	tell application "System Events"
		try
			set end of out to my textOf(name of e)
		end try
		try
			set end of out to my textOf(description of e)
		end try
		try
			set end of out to my textOf(value of e)
		end try
	end tell
	return out
end labelsOf

on textOf(x)
	if x is missing value then return ""
	try
		return x as text
	on error
		return ""
	end try
end textOf

on quitItem(p)
	set out to ""
	tell application "System Events"
		set mbar to menu bar 1 of p
		repeat with barItem in menu bar items of mbar
			set out to out & "menu: " & my textOf(name of barItem) & linefeed
		end repeat
		-- Menu bar item 1 is the Apple menu; item 2 is the app menu.
		repeat with mi in menu items of menu 1 of menu bar item 2 of mbar
			set t to my textOf(name of mi)
			if t starts with "Quit" then
				set c to my textOf(value of attribute "AXMenuItemCmdChar" of mi)
				set m to my textOf(value of attribute "AXMenuItemCmdModifiers" of mi)
				set out to out & "app menu item: " & t & " | AXMenuItemCmdChar=" & c & " | AXMenuItemCmdModifiers=" & m & " (0 = Command only)" & linefeed
			end if
		end repeat
	end tell
	return out
end quitItem

on dumpTree(p)
	set out to ""
	tell application "System Events"
		if (count of windows of p) is 0 then return "no window"
		set els to entire contents of window 1 of p
	end tell
	repeat with itemRef in els
		set e to contents of itemRef
		set r to ""
		set s to ""
		try
			tell application "System Events" to set r to role of e
		end try
		try
			tell application "System Events" to set s to my textOf(subrole of e)
		end try
		set AppleScript's text item delimiters to " | "
		set l to (my labelsOf(e)) as text
		set AppleScript's text item delimiters to ""
		set out to out & r & " [" & s & "] " & l & linefeed
	end repeat
	return out
end dumpTree
