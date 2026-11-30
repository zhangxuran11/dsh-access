//go:build linux

package main

import (
	"os/exec"
	"syscall"
)

// launch 用新会话启动浏览器，避免它跟随当前终端的进程组。
func launch(browser string, args []string) error {
	cmd := exec.Command(browser, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
