; 混流 HunFlow NSIS 钩子：卸载时删除开机自启动注册表项，不残留。
; 自启动写在当前用户 Run 项（HKCU），卸载在同一用户上下文执行，可直接删。
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "HunFlow"
!macroend
