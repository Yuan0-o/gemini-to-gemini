; GTG Client Windows NSIS Installer Script (Unicode, Per-User, Zero-UAC)
; Build with: makensis /DAPP_VERSION="1.5.5" /DEXE_PATH="..." /DICON_PATH="..." /DOUT_FILE="..." installer.nsi

Unicode True
SetCompressor /SOLID lzma

!ifndef APP_VERSION
  !define APP_VERSION "1.5.5"
!endif
!ifndef APP_NAME
  !define APP_NAME "GTG"
!endif
!ifndef EXE_NAME
  !define EXE_NAME "GTG-client.exe"
!endif
!ifndef EXE_PATH
  !define EXE_PATH "..\src-tauri\target\release\GTG-client.exe"
!endif
!ifndef ICON_PATH
  !define ICON_PATH "..\src-tauri\icons\icon.ico"
!endif
!ifndef README_PATH
  !define README_PATH "..\release-readme.txt"
!endif
!ifndef STOP_SCRIPT_PATH
  !define STOP_SCRIPT_PATH "stop-target-instance.ps1"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "GTG-${APP_VERSION}-win-x64-setup-client.exe"
!endif

!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GTGClient"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\GTG"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "${APP_NAME}"
VIAddVersionKey "FileDescription" "${APP_NAME} Windows Client Installer (Local Bridge & Workspace)"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "CompanyName" "gemini-to-gemini"
VIAddVersionKey "LegalCopyright" "MIT License"

!include "MUI2.nsh"
!include "FileFunc.nsh"

!define MUI_ABORTWARNING
!define MUI_ICON "${ICON_PATH}"
!define MUI_UNICON "${ICON_PATH}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE_NAME}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 ${APP_NAME}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

; Path-scoped stop routine: ONLY targets $INSTDIR\${EXE_NAME}, NEVER kills unrelated portable instances!
!macro StopTargetInstallInstance ACTION_LABEL
  InitPluginsDir
  File "/oname=$PLUGINSDIR\stop-target-instance.ps1" "${STOP_SCRIPT_PATH}"
  _stop_retry_${ACTION_LABEL}:
  nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-target-instance.ps1" -TargetExePath "$INSTDIR\${EXE_NAME}" -GraceTimeoutMs 3500'
  Pop $0
  ${If} $0 == 2
    IfSilent _stop_force_silent_${ACTION_LABEL} 0
    MessageBox MB_ABORTRETRYIGNORE|MB_ICONEXCLAMATION "检测到位于以下安装目录的 ${APP_NAME} 仍在运行：$\r$\n$INSTDIR\${EXE_NAME}$\r$\n$\r$\n请先在托盘右键选择「完全退出」后点击「重试」。$\r$\n- 重试：重新检测是否已退出$\r$\n- 忽略：仅强制结束该安装目录的进程（不影响其他路径的便携版）$\r$\n- 中止：取消本次操作" IDRETRY _stop_retry_${ACTION_LABEL} IDIGNORE _stop_confirm_force_${ACTION_LABEL}
    Abort "用户已取消操作（目标目录中的 ${APP_NAME} 仍在运行）。"
    _stop_confirm_force_${ACTION_LABEL}:
    MessageBox MB_YESNO|MB_ICONEXCLAMATION "确认仅强制结束 $INSTDIR\${EXE_NAME} 吗？（其他目录的便携版不会被关闭）" IDNO _stop_retry_${ACTION_LABEL}
    _stop_force_silent_${ACTION_LABEL}:
    nsExec::ExecToLog 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-target-instance.ps1" -TargetExePath "$INSTDIR\${EXE_NAME}" -GraceTimeoutMs 1000 -ForceAfterGrace'
    Pop $0
    ${If} $0 != 0
      Abort "无法停止目标安装目录中的 ${APP_NAME}，请手动退出后重试。"
    ${EndIf}
  ${EndIf}
!macroend

!include "LogicLib.nsh"

Section "MainApplication" SecMain
  SectionIn RO

  ; Confirm target install dir identity & request graceful exit first; NEVER blindly kill other portable copies!
  !insertmacro StopTargetInstallInstance "install"

  SetOutPath "$INSTDIR"
  File "${EXE_PATH}"
  File /nonfatal "${README_PATH}"
!ifdef WEBVIEW2_DLL
  File /nonfatal "${WEBVIEW2_DLL}"
!endif

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Shortcuts: Start Menu & Desktop
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${EXE_NAME}" "" "$INSTDIR\${EXE_NAME}" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${EXE_NAME}" "" "$INSTDIR\${EXE_NAME}" 0

  ; Register Windows Add/Remove Programs metadata (per-user HKCU)
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "gemini-to-gemini"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${EXE_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  ; Confirm target install dir identity & request graceful exit first; NEVER blindly kill other portable copies!
  !insertmacro StopTargetInstallInstance "uninstall"

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"

  Delete "$INSTDIR\${EXE_NAME}"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\README.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINST_KEY}"
SectionEnd
