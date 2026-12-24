Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
Name "Codex 远程"
OutFile "..\dist\Codex-Remote-Setup-0.6.0-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\CodexRemote"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32
SetOverwrite on
ShowInstDetails nevershow
AutoCloseWindow true
BrandingText "Codex Remote  0.6.0"
!define MUI_ICON "..\build\remote.ico"
!define MUI_UNICON "..\build\remote.ico"
VIProductVersion "0.6.0.0"
VIAddVersionKey "ProductName" "Codex 远程"
VIAddVersionKey "FileDescription" "Codex Remote Windows Installer"
VIAddVersionKey "FileVersion" "0.6.0"
VIAddVersionKey "LegalCopyright" "Codex Remote contributors · AGPL-3.0"
!define PRODUCTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexRemote"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "需要 64 位 Windows。"
    Abort
  ${EndIf}
  ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full" "Release"
  ${If} $0 < 461808
    MessageBox MB_ICONSTOP "需要 .NET Framework 4.7.2 或更高版本。请先运行 Windows 更新。"
    Abort
  ${EndIf}
FunctionEnd

Section
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "..\build\app\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/TESTONLY" $1
  IfErrors register
    FileOpen $2 "$INSTDIR\.test-install" w
    FileClose $2
    Goto end
  register:
    CreateShortcut "$DESKTOP\Codex 远程.lnk" "$INSTDIR\CodexRemote.exe"
    CreateShortcut "$SMPROGRAMS\Codex 远程.lnk" "$INSTDIR\CodexRemote.exe"
    WriteRegStr HKCU "${PRODUCTKEY}" "DisplayName" "Codex 远程"
    WriteRegStr HKCU "${PRODUCTKEY}" "DisplayVersion" "0.6.0"
    WriteRegStr HKCU "${PRODUCTKEY}" "DisplayIcon" "$INSTDIR\CodexRemote.exe"
    WriteRegStr HKCU "${PRODUCTKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "${PRODUCTKEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${PRODUCTKEY}" "URLInfoAbout" "https://github.com/hopper9527/zeus-gpt-remote"
    WriteRegDWORD HKCU "${PRODUCTKEY}" "NoModify" 1
    WriteRegDWORD HKCU "${PRODUCTKEY}" "NoRepair" 1
    IfSilent end
    Exec '"$INSTDIR\CodexRemote.exe"'
  end:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  IfFileExists "$INSTDIR\.test-install" files
    ReadRegStr $0 HKCU "${PRODUCTKEY}" "InstallLocation"
    StrCmp $0 "$INSTDIR" 0 files
    Delete "$DESKTOP\Codex 远程.lnk"
    Delete "$SMPROGRAMS\Codex 远程.lnk"
    DeleteRegKey HKCU "${PRODUCTKEY}"
  files:
  Delete "$INSTDIR\.test-install"
  !include "..\build\uninstall.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
