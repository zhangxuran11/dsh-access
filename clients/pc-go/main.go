// Command dsh-access-pc 是 dsh-access 的 PC 客户端启动器。
//
// 它本身不渲染界面：打开 hub 的 Web 控制台（也就是 dsh web 本体）在一个
// Chromium 系浏览器的应用窗口里，用独立 profile 隔离登录态。这样
// 功能与 dsh web 完全一致，插件 UI 也能原生渲染。
//
// 设计约束：
//   - 纯 Go、CGO_ENABLED=0，一条命令交叉编译出 Windows/Linux 单文件；
//   - 不依赖 Node/Python/Go 运行时，只需要系统里有 Edge/Chrome/Chromium；
//   - 配置持久化在用户配置目录，不用每次带参数。
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	appName        = "dsh-access-pc"
	defaultHub     = "https://xrzhang.online"
	defaultWindow  = "1440,900"
	configFileName = "config.json"
)

var version = "0.1.0"

// Config 是持久化在用户配置目录里的设置。
type Config struct {
	// Hub 是控制台地址，例如 https://xrzhang.online。
	Hub string `json:"hub"`
	// Window 是窗口尺寸，格式 "宽,高"。
	Window string `json:"window"`
	// Profile 是浏览器配置目录；空表示用默认位置。
	Profile string `json:"profile,omitempty"`
}

func main() {
	var (
		hubFlag     = flag.String("hub", "", "hub 地址，例如 https://xrzhang.online")
		windowFlag  = flag.String("window", "", "窗口尺寸，例如 1440x900")
		profileFlag = flag.String("profile", "", "浏览器配置目录（隔离登录态）")
		checkFlag   = flag.Bool("check", false, "只检查 hub 可达性，不打开窗口")
		printFlag   = flag.Bool("print-config", false, "打印当前配置路径与内容后退出")
		versionFlag = flag.Bool("version", false, "打印版本")
	)
	flag.Parse()

	if *versionFlag {
		fmt.Printf("%s %s (%s/%s)\n", appName, version, runtime.GOOS, runtime.GOARCH)
		return
	}

	cfg, cfgPath, err := loadConfig()
	if err != nil {
		fail("读取配置失败: %v", err)
	}
	if *hubFlag != "" {
		cfg.Hub = *hubFlag
	}
	if *windowFlag != "" {
		cfg.Window = *windowFlag
	}
	if *profileFlag != "" {
		cfg.Profile = *profileFlag
	}
	if err := saveConfig(cfgPath, cfg); err != nil {
		// 配置目录不可写不应该阻止启动：本次仍按参数运行，只是不持久化。
		fmt.Fprintf(os.Stderr, "[%s] 警告：配置未持久化（%v）\n", appName, err)
	}

	if *printFlag {
		data, _ := json.MarshalIndent(cfg, "", "  ")
		fmt.Printf("配置文件: %s\n%s\n", cfgPath, data)
		return
	}

	if *checkFlag {
		if err := checkHub(cfg.Hub); err != nil {
			fail("hub 不可达: %v", err)
		}
		fmt.Printf("CHECK PASS  %s  (配置: %s)\n", cfg.Hub, cfgPath)
		return
	}

	browser, err := findBrowser()
	if err != nil {
		fail("%v", err)
	}
	profileDir := cfg.Profile
	if profileDir == "" {
		if dir, err := configDir(); err == nil {
			profileDir = filepath.Join(dir, "browser-profile")
		} else {
			fail("无法确定用户配置目录: %v", err)
		}
	}
	if err := os.MkdirAll(profileDir, 0o755); err != nil {
		fail("创建浏览器配置目录失败 (%s): %v", profileDir, err)
	}

	args := []string{
		"--app=" + cfg.Hub,
		"--user-data-dir=" + profileDir,
		"--window-size=" + cfg.Window,
		"--no-first-run",
		"--no-default-browser-check",
	}
	if err := launch(browser, args); err != nil {
		fail("启动浏览器失败: %v", err)
	}

	fmt.Printf("已在应用窗口中打开 %s\n", cfg.Hub)
	fmt.Printf("浏览器: %s\n", browser)
	fmt.Printf("配置目录: %s\n", profileDir)
	fmt.Printf("配置文件: %s\n", cfgPath)
}

// configDir 返回配置目录；DSH_ACCESS_CONFIG_DIR 可覆盖（便携/测试用）。
func configDir() (string, error) {
	if dir := os.Getenv("DSH_ACCESS_CONFIG_DIR"); dir != "" {
		return dir, nil
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "dsh-access"), nil
}

// loadConfig 读取配置；文件不存在时返回默认值。
func loadConfig() (Config, string, error) {
	dir, err := configDir()
	if err != nil {
		return Config{}, "", err
	}
	path := filepath.Join(dir, configFileName)
	cfg := Config{Hub: defaultHub, Window: defaultWindow}

	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return cfg, path, nil
	}
	if err != nil {
		return cfg, path, err
	}
	// 兼容 Windows 记事本/PowerShell 写入的 UTF-8 BOM。
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, path, fmt.Errorf("%s 不是合法 JSON: %w", path, err)
	}
	if cfg.Hub == "" {
		cfg.Hub = defaultHub
	}
	if cfg.Window == "" {
		cfg.Window = defaultWindow
	}
	return cfg, path, nil
}

// saveConfig 原子写入配置，方便手工改坏后恢复。
func saveConfig(path string, cfg Config) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// checkHub 请求 /login，验证地址与证书都正常。
func checkHub(hub string) error {
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(strings.TrimRight(hub, "/") + "/login")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("/login 返回 %d", resp.StatusCode)
	}
	return nil
}

// findBrowser 按平台找 Chromium 系可执行文件。
func findBrowser() (string, error) {
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		programFiles := os.Getenv("ProgramFiles")
		programFilesX86 := os.Getenv("ProgramFiles(x86)")
		localAppData := os.Getenv("LOCALAPPDATA")
		candidates = []string{
			filepath.Join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
			filepath.Join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
			filepath.Join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
		}
	case "linux":
		for _, name := range []string{"microsoft-edge", "google-chrome", "google-chrome-stable", "chromium", "chromium-browser"} {
			if path, err := exec.LookPath(name); err == nil {
				return path, nil
			}
		}
		candidates = []string{"/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/chromium"}
	default:
		return "", fmt.Errorf("暂不支持 %s/%s", runtime.GOOS, runtime.GOARCH)
	}

	for _, path := range candidates {
		if path == "" {
			continue
		}
		if info, err := os.Stat(path); err == nil && !info.IsDir() {
			return path, nil
		}
	}
	return "", errors.New("找不到 Edge/Chrome/Chromium；请先安装其中之一，或用 --hub 指向本地地址并用浏览器手动打开")
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[%s] %s\n", appName, fmt.Sprintf(format, args...))
	os.Exit(1)
}
