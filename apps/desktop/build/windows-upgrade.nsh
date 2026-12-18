; Preview inherits the stable config. Never let it or a new uninstaller
; consume the previous application's registry entries.
!if "${APP_ID}" == "ai.multica.desktop.lechun"
!ifndef BUILD_UNINSTALLER
  !define LEGACY_GUID "d8b75c36-d208-59aa-9acd-26838c159dc3"
  ; electron-builder's uninstallOldVersion runs the registered uninstaller
  ; with /KEEP_APP_DATA --updated before extracting the replacement.
  !define UNINSTALL_REGISTRY_KEY_2 "Software\Microsoft\Windows\CurrentVersion\Uninstall\${LEGACY_GUID}"

  !macro stopMigration reason
    MessageBox MB_OK|MB_ICONSTOP "${reason} No existing profile was removed." /SD IDOK
    SetErrorLevel 2
    Abort
  !macroend

  ; The default handler can continue if the previous uninstaller failed
  ; to launch. Do not extract new files over a live legacy installation.
  !macro customUnInstallCheck
    ${If} ${Errors}
    ${OrIf} $R0 != 0
      !insertmacro stopMigration "Could not uninstall the previous version. Close the application and retry."
    ${EndIf}
    ReadRegStr $R1 HKCU "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ReadRegStr $R2 HKCU "Software\${LEGACY_GUID}" InstallLocation
    ${If} $R1 != ""
    ${OrIf} $R2 != ""
      !insertmacro stopMigration "The previous Multica installation is still registered."
    ${EndIf}
    ClearErrors
  !macroend

  !macro customInit
    ReadRegStr $R0 HKCU "Software\${LEGACY_GUID}" InstallLocation
    ReadRegStr $R1 HKCU "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${If} $R0 != ""
    ${OrIf} $R1 != ""
      ReadRegStr $R2 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ReadRegStr $R3 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
      ${If} $R2 != ""
      ${OrIf} $R3 != ""
        !insertmacro stopMigration "Both Multica and MissionOS are registered. Resolve the duplicate installation before updating."
      ${EndIf}
      ${If} $R0 == ""
      ${OrIfNot} ${FileExists} "$R0\Multica.exe"
      ${OrIfNot} ${FileExists} "$R0\Uninstall Multica.exe"
        !insertmacro stopMigration "Repair the incomplete Multica installation before updating."
      ${EndIf}
      ${If} $R1 != '"$R0\Uninstall Multica.exe" /currentuser'
      ${AndIf} $R1 != '"$R0\Uninstall Multica.exe"'
        !insertmacro stopMigration "Unexpected Multica uninstall command. Repair the installation before updating."
      ${EndIf}

      ; Keep the original database and OS-encrypted credentials in place.
      ; A fixed directory marker also makes interrupted migrations retryable.
      ${If} ${FileExists} "$APPDATA\Multica\*.*"
      ${AndIfNot} ${FileExists} "$APPDATA\Multica Lechun\.use-multica-profile\*.*"
        ${If} ${FileExists} "$APPDATA\Multica Lechun\*.*"
          !insertmacro stopMigration "Both Multica and MissionOS profiles exist. Back up and resolve the duplicate profiles before updating."
        ${EndIf}
        ClearErrors
        CreateDirectory "$APPDATA\Multica Lechun\.use-multica-profile"
        ${If} ${Errors}
          !insertmacro stopMigration "Could not record the existing Multica profile."
        ${EndIf}
      ${EndIf}
      StrCpy $INSTDIR $R0
    ${EndIf}
    ClearErrors
  !macroend
!endif
!endif
