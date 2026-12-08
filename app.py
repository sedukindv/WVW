"""Launch the WVW application with a single process for its media workers."""

if __name__ == "__main__":
    from wvw.launcher import main
    main()
else:
    from wvw.application import create_app
    app = create_app()
