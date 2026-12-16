[Setup]
AppId=com.kaiye.meetingroom
AppName=Meeting Room
AppVersion=0.2.3-webview2.1
AppPublisher=kaiye
AppPublisherURL=https://github.com/kaiye/meeting-room
VersionInfoVersion=0.2.3.1
AppMutex=Local\com.kaiye.meetingroom
DefaultDirName={localappdata}\Programs\Meeting Room
DefaultGroupName=Meeting Room
UninstallDisplayIcon={app}\Meeting Room.exe
OutputDir=..\..\out
OutputBaseFilename=Meeting-Room-Windows-x64-Setup
SetupIconFile=logo.ico
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
WizardStyle=modern
Compression=lzma2/normal
SolidCompression=yes
DisableProgramGroupPage=yes
CloseApplications=no
RestartApplications=no

[Files]
Source: "..\..\out\app\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Meeting Room"; Filename: "{app}\Meeting Room.exe"; AppUserModelID: "com.kaiye.meetingroom"
Name: "{autodesktop}\Meeting Room"; Filename: "{app}\Meeting Room.exe"; AppUserModelID: "com.kaiye.meetingroom"

[Run]
Filename: "{app}\Meeting Room.exe"; Description: "{cm:LaunchProgram,Meeting Room}"; Flags: nowait postinstall skipifsilent
