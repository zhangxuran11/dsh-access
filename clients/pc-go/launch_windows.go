//go:build windows

package main

import (
	"os/exec"
	"syscall"
)

// launch 启动浏览器并立即脱离父进程，避免关闭本程序时把窗口带走。
func launch(browser string, args []string) error {
	cmd := exec.Command(browser, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		// 不弹控制台；浏览器窗口本身正常显示。
		HideWindow:    true,
		CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP,
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
