# Usage: elixir coverage.exs CHECKOUT COVERDATA...
# Reads source paths relative to CHECKOUT from stdin, one a line. For each COVERDATA file, prints one line per source
# its modules come from: COVERDATA, source, the lines it ran, the lines it did not run (comma-separated), tab-separated.
[checkout | exports] = System.argv()
checkout = Path.expand(checkout)
wanted = IO.read(:stdio, :eof) |> String.split("\n", trim: true) |> MapSet.new()

sources =
  for beam <- Path.wildcard(Path.join(checkout, "_build/test/lib/*/ebin/*.beam")),
      {:ok, {module, [compile_info: info]}} <- [:beam_lib.chunks(String.to_charlist(beam), [:compile_info])],
      source = Path.relative_to(to_string(info[:source] || ""), checkout),
      MapSet.member?(wanted, source),
      into: %{},
      do: {module, source}

for export <- exports do
  {:ok, _} = :cover.start()
  :ok = :cover.import(String.to_charlist(export))
  imported = MapSet.new(:cover.imported_modules())

  sources
  |> Enum.filter(fn {module, _} -> MapSet.member?(imported, module) end)
  |> Enum.flat_map(fn {module, source} ->
    {:ok, rows} = :cover.analyse(module, :calls, :line)
    for {{_, line}, calls} <- rows, line > 0, do: {source, line, calls}
  end)
  |> Enum.group_by(&elem(&1, 0))
  |> Enum.each(fn {source, rows} ->
    {ran, not_ran} = Enum.split_with(rows, fn {_, _, calls} -> calls > 0 end)
    lines = fn rows -> rows |> Enum.map(&elem(&1, 1)) |> Enum.uniq() |> Enum.sort() |> Enum.join(",") end
    IO.puts(Enum.join([export, source, lines.(ran), lines.(not_ran)], "\t"))
  end)

  :cover.stop()
end
