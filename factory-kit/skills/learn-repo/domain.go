// Inspect imports without compiling application code or invoking generators.
package main

import (
	"encoding/json"
	"go/parser"
	"go/token"
	"os"
	"strconv"
	"strings"
)

type Request struct {
	Files   []string
	Module  string
	Domain  string
	Allowed []string
}

func main() {
	var request Request
	if err := json.NewDecoder(os.Stdin).Decode(&request); err != nil {
		panic(err)
	}
	prefix := request.Module + "/" + request.Domain + "/"
	rows := [][]any{}
	for _, name := range request.Files {
		if !strings.HasPrefix(name, request.Domain+"/") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		context := strings.Split(strings.TrimPrefix(name, request.Domain+"/"), "/")[0]
		set := token.NewFileSet()
		file, err := parser.ParseFile(set, name, nil, parser.ImportsOnly)
		if err != nil {
			panic(err)
		}
		for _, spec := range file.Imports {
			dep, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				panic(err)
			}
			if !strings.HasPrefix(dep, request.Module+"/") {
				continue
			}
			allowed := dep == prefix+context || strings.HasPrefix(dep, prefix+context+"/")
			for _, dir := range request.Allowed {
				base := request.Module + "/" + dir
				allowed = allowed || dep == base || strings.HasPrefix(dep, base+"/")
			}
			if !allowed {
				rows = append(rows, []any{name, set.Position(spec.Pos()).Line, "domain-import"})
			}
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(rows); err != nil {
		panic(err)
	}
}
