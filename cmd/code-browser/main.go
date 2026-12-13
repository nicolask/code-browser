package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/d0d0-the-bird/code-browser/internal/gitrepo"
	"github.com/d0d0-the-bird/code-browser/internal/httpserver"
	"github.com/d0d0-the-bird/code-browser/internal/workspace"
)

type options struct {
	root       string
	host       string
	port       int
	noOpen     bool
	check      bool
	nativeGit  bool
	help       bool
	allowHosts []string
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(arguments []string, stdout, stderr io.Writer) int {
	options, err := parseOptions(arguments)
	if err != nil {
		fmt.Fprintln(stderr, err)
		printUsage(stderr)
		return 2
	}
	if options.help {
		printUsage(stdout)
		return 0
	}
	root, err := expandRoot(options.root)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}

	var repositoryOptions []gitrepo.OpenOption
	if options.nativeGit {
		repositoryOptions = append(repositoryOptions, gitrepo.PreferNativeGit())
	}
	repository, err := gitrepo.Open(root, repositoryOptions...)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	work, err := workspace.New(root, workspace.WithCandidateProvider(repository))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	defer work.Close()

	if options.check {
		info, infoErr := repository.Info(context.Background())
		if infoErr != nil {
			fmt.Fprintln(stderr, infoErr)
			return 1
		}
		branch := "none"
		if info.Branch != nil {
			branch = *info.Branch
		}
		fmt.Fprintf(stdout, "Code browser Go backend OK. Root: %s Git backend: %s Branch: %s\n", work.Root(), info.Backend, branch)
		return 0
	}

	listener, err := net.Listen("tcp", net.JoinHostPort(options.host, strconv.Itoa(options.port)))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer listener.Close()

	// Local addition: linked worktrees of the same repository are served by
	// this instance as well (?wt=<name>), with the same Git backend.
	handler := httpserver.New(work, repository, httpserver.WithWorktrees(func(root string) (*workspace.Workspace, *gitrepo.Repository, error) {
		worktreeRepository, err := gitrepo.Open(root, repositoryOptions...)
		if err != nil {
			return nil, nil, err
		}
		worktreeWork, err := workspace.New(root, workspace.WithCandidateProvider(worktreeRepository))
		if err != nil {
			return nil, nil, err
		}
		return worktreeWork, worktreeRepository, nil
	}))
	defer handler.Close()

	server := &http.Server{
		Handler:           httpserver.HostGuard(allowedHosts(options), handler),
		ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout:      5 * time.Minute,
		IdleTimeout:       60 * time.Second,
	}
	port := listener.Addr().(*net.TCPAddr).Port
	shownHost := options.host
	if shownHost == "0.0.0.0" || shownHost == "::" || shownHost == "" {
		shownHost = "127.0.0.1"
	}
	url := "http://" + net.JoinHostPort(shownHost, strconv.Itoa(port)) + "/"
	fmt.Fprintf(stdout, "Code browser: %s\nRoot: %s\n", url, work.Root())
	if !options.noOpen {
		if err := openBrowser(url); err != nil {
			fmt.Fprintf(stderr, "Unable to open browser: %v\n", err)
		}
	}

	signalContext, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	serveErrors := make(chan error, 1)
	go func() {
		serveErrors <- server.Serve(listener)
	}()

	select {
	case <-signalContext.Done():
		fmt.Fprintln(stdout, "Stopping code browser.")
		shutdownContext, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownContext); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		err = <-serveErrors
	case err = <-serveErrors:
	}
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

func parseOptions(arguments []string) (options, error) {
	result := options{root: ".", host: "127.0.0.1", port: 8787}
	rootSet := false
	for index := 0; index < len(arguments); index++ {
		argument := arguments[index]
		switch {
		case argument == "--":
			if index+1 >= len(arguments) || rootSet || index+2 != len(arguments) {
				return options{}, errors.New("-- must be followed by exactly one root directory")
			}
			result.root = arguments[index+1]
			rootSet = true
			index++
		case argument == "-h" || argument == "--help":
			result.help = true
		case argument == "--no-open":
			result.noOpen = true
		case argument == "--check":
			result.check = true
		case argument == "--native-git":
			result.nativeGit = true
		case argument == "--host" || argument == "--port" || argument == "--allow-host":
			if index+1 >= len(arguments) {
				return options{}, fmt.Errorf("missing value for %s", argument)
			}
			index++
			if argument == "--host" {
				result.host = arguments[index]
			} else if argument == "--allow-host" {
				result.allowHosts = append(result.allowHosts, arguments[index])
			} else if err := setPort(&result, arguments[index]); err != nil {
				return options{}, err
			}
		case strings.HasPrefix(argument, "--host="):
			result.host = strings.TrimPrefix(argument, "--host=")
		case strings.HasPrefix(argument, "--allow-host="):
			result.allowHosts = append(result.allowHosts, strings.TrimPrefix(argument, "--allow-host="))
		case strings.HasPrefix(argument, "--port="):
			if err := setPort(&result, strings.TrimPrefix(argument, "--port=")); err != nil {
				return options{}, err
			}
		case strings.HasPrefix(argument, "-"):
			return options{}, fmt.Errorf("unknown option: %s", argument)
		default:
			if rootSet {
				return options{}, errors.New("only one root directory may be specified")
			}
			result.root = argument
			rootSet = true
		}
	}
	return result, nil
}

// allowedHosts lists the Host header names the server answers: the loopback
// names, the bind address unless it is a wildcard, and every --allow-host.
func allowedHosts(options options) []string {
	hosts := []string{"127.0.0.1", "localhost", "::1"}
	if options.host != "" && options.host != "0.0.0.0" && options.host != "::" {
		hosts = append(hosts, options.host)
	}
	return append(hosts, options.allowHosts...)
}

func setPort(options *options, value string) error {
	port, err := strconv.Atoi(value)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("invalid port: %s", value)
	}
	options.port = port
	return nil
}

func expandRoot(root string) (string, error) {
	if root == "~" || strings.HasPrefix(root, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		if root == "~" {
			root = home
		} else {
			root = filepath.Join(home, strings.TrimPrefix(root, "~/"))
		}
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(absRoot)
}

func openBrowser(url string) error {
	var command *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		command = exec.Command("open", url)
	case "windows":
		command = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		command = exec.Command("xdg-open", url)
	}
	if err := command.Start(); err != nil {
		return err
	}
	return command.Process.Release()
}

func printUsage(output io.Writer) {
	fmt.Fprintln(output, "Usage: code-browser [root] [--host HOST] [--port PORT] [--allow-host NAME]... [--no-open] [--native-git] [--check]")
}
